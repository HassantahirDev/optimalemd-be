import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import Stripe from 'stripe';
import { AppointmentStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MailerService } from '../mailer/mailer.service';
import { GoogleCalendarService } from '../google-calendar/google-calendar.service';
import { PaymentLedgerService } from '../payments/payment-ledger.service';
import { dateStringToUTC, dateTimeToUTC, toISODateString } from '../common/utils/timezone.utils';
import { generateNextPatientId } from '../common/utils/patient-id.utils';
import { CreateIntroCallDto } from './dto/intro-call.dto';
import { doctorNotificationEmail, guestConfirmationEmail, signupInviteEmail } from './intro-call-emails';

export const INTRO_CALL_PI_KIND = 'intro_call';
export const INTRO_CALLS_SERVICE = 'INTRO_CALLS_SERVICE';

const PRICE_CENTS = 1500;
const CALL_MINUTES = 15;
const SERVICE_NAME = 'Intro Call (15 min)';
/** Earliest bookable start, so the physician is never surprised by a call. */
const MIN_LEAD_MINUTES = 60;
const BOOKING_WINDOW_DAYS = 21;
/** Unpaid holds are released after this long (the card form stays open meanwhile). */
const HOLD_MINUTES = 20;

const ACTIVE_STATUSES: AppointmentStatus[] = [
  AppointmentStatus.PENDING,
  AppointmentStatus.CONFIRMED,
  AppointmentStatus.IN_PROGRESS,
];

/**
 * Paid 15-minute intro calls booked from the public site without an account.
 *
 * The guest becomes a User flagged isIntroGuest (no password) and the call is a
 * normal Appointment flagged isIntroCall, so slots, reminders, Meet links and the
 * doctor's views all keep working. Signing up later with the same email upgrades
 * that User (see NewSignupService / AuthService).
 *
 * Which physician takes intro calls is set by INTRO_CALL_DOCTOR_EMAIL. Their name
 * is never returned by the public endpoints or put in guest-facing emails.
 */
@Injectable()
export class IntroCallsService {
  private readonly logger = new Logger(IntroCallsService.name);
  private readonly stripe: Stripe;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly mailer: MailerService,
    private readonly calendar: GoogleCalendarService,
    private readonly ledger: PaymentLedgerService,
  ) {
    this.stripe = new Stripe(this.config.get<string>('STRIPE_SECRET_KEY') as string, {
      apiVersion: '2025-10-29.clover' as any,
    });
  }

  // ───────────────────────── Public ─────────────────────────

  /** Open intro-call times for the next three weeks, as absolute instants. */
  async listOpenSlots() {
    const doctor = await this.introDoctor();
    const now = new Date();
    const earliest = new Date(now.getTime() + MIN_LEAD_MINUTES * 60_000);
    const fromDate = dateStringToUTC(toISODateString(now));
    const toDate = new Date(fromDate.getTime() + BOOKING_WINDOW_DAYS * 86_400_000);

    const slots = await this.prisma.slot.findMany({
      where: {
        isAvailable: true,
        schedule: { doctorId: doctor.id, isAvailable: true, date: { gte: fromDate, lte: toDate } },
      },
      select: { id: true, startTime: true, schedule: { select: { date: true } } },
      orderBy: [{ schedule: { date: 'asc' } }, { startTime: 'asc' }],
    });

    return {
      priceCents: PRICE_CENTS,
      durationMinutes: CALL_MINUTES,
      slots: slots
        .map((s) => ({ id: s.id, startsAt: dateTimeToUTC(toISODateString(s.schedule.date), s.startTime) }))
        .filter((s) => s.startsAt >= earliest)
        .map((s) => ({ id: s.id, startsAt: s.startsAt.toISOString() })),
    };
  }

  /** Creates/updates the guest, holds the slot and returns a card PaymentIntent. */
  async createBooking(dto: CreateIntroCallDto) {
    if (!dto.consent) throw new BadRequestException('Please accept the telehealth consent to continue');
    const dob = new Date(`${dto.dateOfBirth}T00:00:00.000Z`);
    const age = (Date.now() - dob.getTime()) / (365.25 * 86_400_000);
    if (Number.isNaN(age) || age < 18 || age > 110) {
      throw new BadRequestException('Intro calls are available to adults 18 and over');
    }

    const doctor = await this.introDoctor();
    const slot = await this.prisma.slot.findUnique({
      where: { id: dto.slotId },
      select: { id: true, isAvailable: true, startTime: true, schedule: { select: { doctorId: true, date: true } } },
    });
    if (!slot || slot.schedule.doctorId !== doctor.id) throw new NotFoundException('That time is no longer available');
    const dateStr = toISODateString(slot.schedule.date);
    const startsAt = dateTimeToUTC(dateStr, slot.startTime);
    if (startsAt.getTime() < Date.now() + MIN_LEAD_MINUTES * 60_000) {
      throw new ConflictException('That time is too soon. Please pick a later time.');
    }

    const guest = await this.upsertGuest(dto);

    // One upcoming intro call per person; a retried checkout replaces the unpaid one.
    const existing = await this.prisma.appointment.findMany({
      where: { patientId: guest.id, isIntroCall: true, status: { in: ACTIVE_STATUSES } },
      select: { id: true, isPaid: true, slotId: true, appointmentDate: true, appointmentTime: true },
    });
    const upcomingPaid = existing.find(
      (a) => a.isPaid && dateTimeToUTC(toISODateString(a.appointmentDate), a.appointmentTime) > new Date(),
    );
    if (upcomingPaid) {
      throw new ConflictException(
        'You already have an intro call booked. Check your email for the details, or reply to it to reschedule.',
      );
    }
    for (const stale of existing.filter((a) => !a.isPaid)) await this.releaseHold(stale.id);

    const service = await this.introService();
    const appointment = await this.prisma.$transaction(async (tx) => {
      const held = await tx.slot.updateMany({ where: { id: slot.id, isAvailable: true }, data: { isAvailable: false } });
      if (held.count !== 1) throw new ConflictException('Someone just booked that time. Please pick another.');
      return tx.appointment.create({
        data: {
          patientId: guest.id,
          doctorId: doctor.id,
          serviceId: service.id,
          slotId: slot.id,
          appointmentDate: dateStringToUTC(dateStr),
          appointmentTime: slot.startTime,
          selectedSlotTime: slot.startTime,
          duration: CALL_MINUTES,
          amount: PRICE_CENTS / 100,
          status: AppointmentStatus.PENDING,
          isPaid: false,
          isIntroCall: true,
          patientNotes: dto.reason || null,
        },
        select: { id: true },
      });
    });

    let pi: Stripe.PaymentIntent;
    try {
      pi = await this.stripe.paymentIntents.create(
        {
          amount: PRICE_CENTS,
          currency: 'usd',
          payment_method_types: ['card'],
          receipt_email: guest.primaryEmail!,
          description: 'FormaMD 15-minute intro call',
          metadata: {
            kind: INTRO_CALL_PI_KIND,
            appointmentId: appointment.id,
            userId: guest.id,
            timeZone: dto.timeZone || '',
          },
        },
        { idempotencyKey: `intro-call-${appointment.id}` },
      );
      await this.prisma.payment.create({
        data: {
          appointmentId: appointment.id,
          stripePaymentId: pi.id,
          paymentIntent: pi.id,
          amount: PRICE_CENTS / 100,
          status: 'PENDING',
        },
      });
    } catch (err: any) {
      await this.releaseHold(appointment.id);
      this.logger.error(`Intro call payment setup failed: ${err?.message}`);
      throw new ServiceUnavailableException('We could not start the payment. Please try again.');
    }

    return {
      bookingId: appointment.id,
      clientSecret: pi.client_secret,
      amountCents: PRICE_CENTS,
      startsAt: startsAt.toISOString(),
      holdMinutes: HOLD_MINUTES,
    };
  }

  /** Called by the page after the card payment succeeds. */
  async confirmBooking(paymentIntentId: string) {
    const pi = await this.stripe.paymentIntents.retrieve(paymentIntentId);
    if (pi.metadata?.kind !== INTRO_CALL_PI_KIND) throw new NotFoundException('Booking not found');
    if (pi.status !== 'succeeded') throw new BadRequestException('Payment has not completed yet.');
    const appt = await this.handlePaymentSucceeded(pi);
    if (!appt) throw new NotFoundException('Booking not found');
    return {
      startsAt: dateTimeToUTC(toISODateString(appt.appointmentDate), appt.appointmentTime).toISOString(),
      email: appt.patient.primaryEmail,
      firstName: appt.patient.firstName,
      meetLink: appt.googleMeetLink,
    };
  }

  /**
   * Idempotent: safe from the confirm endpoint and the Stripe webhook alike.
   * Confirms the call, creates the Meet link and sends the emails exactly once.
   */
  async handlePaymentSucceeded(pi: Stripe.PaymentIntent) {
    const appointmentId = pi.metadata?.appointmentId;
    if (!appointmentId || pi.status !== 'succeeded') return null;

    const payment = await this.prisma.payment.findUnique({ where: { appointmentId }, select: { paymentIntent: true } });
    if (!payment || payment.paymentIntent !== pi.id) {
      // The hold was released before the payment landed: give the money back.
      await this.refundOrphan(pi, 'booking expired before payment completed');
      return null;
    }

    const claim = await this.prisma.appointment.updateMany({
      where: { id: appointmentId, isIntroCall: true, isPaid: false },
      data: { isPaid: true, status: AppointmentStatus.CONFIRMED, confirmedAt: new Date(), paymentMethod: 'card' },
    });

    if (claim.count === 1) {
      await this.prisma.payment.update({
        where: { appointmentId },
        data: { status: 'SUCCEEDED', paidAt: new Date(), paymentMethod: 'card' },
      });
      await this.afterConfirmed(appointmentId, pi);
    }

    return this.prisma.appointment.findUnique({
      where: { id: appointmentId },
      select: {
        appointmentDate: true,
        appointmentTime: true,
        googleMeetLink: true,
        patient: { select: { firstName: true, primaryEmail: true } },
      },
    });
  }

  /** Releases unpaid holds so the slot reopens quickly (checks Stripe first). */
  @Cron('0 */5 * * * *')
  async releaseExpiredHolds() {
    const cutoff = new Date(Date.now() - HOLD_MINUTES * 60_000);
    const stale = await this.prisma.appointment.findMany({
      where: { isIntroCall: true, isPaid: false, status: AppointmentStatus.PENDING, createdAt: { lt: cutoff } },
      select: { id: true, payment: { select: { paymentIntent: true } } },
      take: 50,
    });
    for (const appt of stale) {
      try {
        const piId = appt.payment?.paymentIntent;
        if (piId) {
          const pi = await this.stripe.paymentIntents.retrieve(piId);
          if (pi.status === 'succeeded') {
            await this.handlePaymentSucceeded(pi);
            continue;
          }
          if (pi.status === 'processing' || pi.status === 'requires_capture') continue;
          if (pi.status !== 'canceled') await this.stripe.paymentIntents.cancel(piId).catch(() => undefined);
        }
        await this.releaseHold(appt.id);
      } catch (err: any) {
        this.logger.warn(`Could not release intro hold ${appt.id}: ${err?.message}`);
      }
    }
  }

  // ───────────────────────── Doctor side ─────────────────────────

  async listForStaff(user: { id: string; userType: string }, scope: 'upcoming' | 'past') {
    this.assertStaff(user);
    const calls = await this.prisma.appointment.findMany({
      where: {
        isIntroCall: true,
        isPaid: true,
        ...(user.userType === 'doctor' ? { doctorId: user.id } : {}),
      },
      select: {
        id: true,
        appointmentDate: true,
        appointmentTime: true,
        status: true,
        visitStatus: true,
        googleMeetLink: true,
        patientNotes: true,
        confirmedAt: true,
        patient: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            primaryEmail: true,
            primaryPhone: true,
            dateOfBirth: true,
            state: true,
            isIntroGuest: true,
            createdAt: true,
          },
        },
      },
    });

    const now = Date.now();
    const rows = calls
      .map((c) => {
        const startsAt = dateTimeToUTC(toISODateString(c.appointmentDate), c.appointmentTime);
        return {
          id: c.id,
          startsAt: startsAt.toISOString(),
          status: c.status,
          visitStatus: c.visitStatus,
          meetLink: c.googleMeetLink,
          reason: c.patientNotes,
          bookedAt: c.confirmedAt,
          patient: {
            id: c.patient.id,
            name: `${c.patient.firstName ?? ''} ${c.patient.lastName ?? ''}`.trim(),
            email: c.patient.primaryEmail,
            phone: c.patient.primaryPhone,
            dateOfBirth: c.patient.dateOfBirth,
            state: c.patient.state,
            // false once they signed up (same record, upgraded)
            hasAccount: !c.patient.isIntroGuest,
          },
          // Treat the call as "past" a little after its end so it stays at the top while running.
          isPast: startsAt.getTime() + (CALL_MINUTES + 15) * 60_000 < now,
        };
      })
      .filter((r) => (scope === 'past' ? r.isPast : !r.isPast))
      .sort((a, b) => (scope === 'past' ? b.startsAt.localeCompare(a.startsAt) : a.startsAt.localeCompare(b.startsAt)));

    return rows;
  }

  /**
   * Admin view: everyone who has paid for an intro call, split into people still
   * without an account ("guests") and those who later signed up ("converted"),
   * plus conversion stats.
   */
  async listGuestsForAdmin(user: { userType: string }, filter: 'guests' | 'converted' | 'all', search?: string) {
    if (user?.userType !== 'admin') throw new ForbiddenException();
    const hadIntroCall = { patientAppointments: { some: { isIntroCall: true, isPaid: true } } };
    const term = (search || '').trim();
    const searchWhere = term
      ? {
          OR: [
            { firstName: { contains: term, mode: 'insensitive' as const } },
            { lastName: { contains: term, mode: 'insensitive' as const } },
            { primaryEmail: { contains: term, mode: 'insensitive' as const } },
            { primaryPhone: { contains: term } },
          ],
        }
      : {};
    const statusWhere =
      filter === 'guests' ? { isIntroGuest: true } : filter === 'converted' ? { introConvertedAt: { not: null } } : {};

    const [people, everyone, converted, revenue] = await Promise.all([
      this.prisma.user.findMany({
        where: { ...hadIntroCall, ...statusWhere, ...searchWhere },
        select: {
          id: true,
          patientId: true,
          firstName: true,
          lastName: true,
          primaryEmail: true,
          primaryPhone: true,
          state: true,
          dateOfBirth: true,
          isIntroGuest: true,
          introConvertedAt: true,
          isSubscribed: true,
          createdAt: true,
          patientAppointments: {
            where: { isIntroCall: true, isPaid: true },
            orderBy: [{ appointmentDate: 'desc' }, { appointmentTime: 'desc' }],
            select: {
              id: true,
              appointmentDate: true,
              appointmentTime: true,
              status: true,
              visitStatus: true,
              patientNotes: true,
              doctor: { select: { firstName: true, lastName: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
      this.prisma.user.count({ where: hadIntroCall }),
      this.prisma.user.count({ where: { ...hadIntroCall, introConvertedAt: { not: null } } }),
      this.prisma.appointment.aggregate({ where: { isIntroCall: true, isPaid: true }, _sum: { amount: true }, _count: true }),
    ]);

    const rows = people.map((p) => {
      const calls = p.patientAppointments.map((a) => ({
        id: a.id,
        startsAt: dateTimeToUTC(toISODateString(a.appointmentDate), a.appointmentTime).toISOString(),
        status: a.status,
        visitStatus: a.visitStatus,
        reason: a.patientNotes,
        // Admin-only view, so the physician's name is fine to show here.
        doctorName: a.doctor ? `Dr. ${a.doctor.firstName} ${a.doctor.lastName}` : null,
      }));
      return {
        id: p.id,
        patientId: p.patientId,
        name: `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim(),
        email: p.primaryEmail,
        phone: p.primaryPhone,
        state: p.state,
        dateOfBirth: p.dateOfBirth,
        status: p.isIntroGuest ? 'GUEST' : 'CONVERTED',
        convertedAt: p.introConvertedAt,
        isMember: p.isSubscribed,
        firstBookedAt: p.createdAt,
        calls,
        latestCallId: calls[0]?.id ?? null,
      };
    });

    return {
      stats: {
        totalPeople: everyone,
        stillGuests: everyone - converted,
        converted,
        conversionRate: everyone ? Math.round((converted / everyone) * 1000) / 10 : 0,
        paidCalls: revenue._count,
        revenue: Number(revenue._sum.amount ?? 0),
      },
      rows,
    };
  }

  async sendSignupInvite(user: { id: string; userType: string }, appointmentId: string) {
    this.assertStaff(user);
    const appt = await this.prisma.appointment.findUnique({
      where: { id: appointmentId },
      select: {
        isIntroCall: true,
        doctorId: true,
        patient: { select: { firstName: true, primaryEmail: true, isIntroGuest: true } },
      },
    });
    if (!appt || !appt.isIntroCall) throw new NotFoundException('Intro call not found');
    if (user.userType === 'doctor' && appt.doctorId !== user.id) throw new ForbiddenException();
    if (!appt.patient.isIntroGuest) throw new BadRequestException('This person already has an account');
    if (!appt.patient.primaryEmail) throw new BadRequestException('No email on file');

    const signupUrl = `${this.frontendUrl()}/register?email=${encodeURIComponent(appt.patient.primaryEmail)}&from=intro`;
    const mail = signupInviteEmail({ firstName: appt.patient.firstName || 'there', signupUrl });
    await this.mailer.sendEmail(appt.patient.primaryEmail, mail.subject, mail.text, mail.html, 'support@formamd.com');
    return { sent: true, email: appt.patient.primaryEmail };
  }

  // ───────────────────────── Internals ─────────────────────────

  private async afterConfirmed(appointmentId: string, pi: Stripe.PaymentIntent) {
    const appt = await this.prisma.appointment.findUnique({
      where: { id: appointmentId },
      include: {
        patient: true,
        doctor: { select: { id: true, email: true } },
      },
    });
    if (!appt) return;
    const patientName = `${appt.patient.firstName ?? ''} ${appt.patient.lastName ?? ''}`.trim();
    const startsAt = dateTimeToUTC(toISODateString(appt.appointmentDate), appt.appointmentTime);
    const timeZone = pi.metadata?.timeZone || 'America/Chicago';

    // Ledger (best-effort; never throws).
    const charge = await this.stripe.charges
      .list({ payment_intent: pi.id, limit: 1 })
      .then((r) => r.data[0])
      .catch(() => undefined);
    await this.ledger.upsertFromStripe({
      stripePaymentIntentId: pi.id,
      stripeChargeId: charge?.id ?? null,
      userId: appt.patientId,
      appointmentId,
      channel: 'PLATFORM',
      category: 'APPOINTMENT',
      billing: 'ONE_TIME',
      amount: PRICE_CENTS / 100,
      currency: 'usd',
      status: 'SUCCEEDED',
      paidAt: new Date(),
      receiptUrl: charge?.receipt_url ?? null,
      cardBrand: charge?.payment_method_details?.card?.brand ?? null,
      cardLast4: charge?.payment_method_details?.card?.last4 ?? null,
      billingEmail: appt.patient.primaryEmail,
      note: 'Intro call (15 min)',
    } as any);

    // Meet link. The event title/description only says "FormaMD Physician"; the
    // guest gets no calendar invite (events are created with sendUpdates: none).
    let meetLink: string | null = null;
    try {
      const meet = await this.calendar.generateMeetLink(
        appt.appointmentDate,
        appt.appointmentTime,
        CALL_MINUTES,
        'FormaMD Physician',
        patientName,
        'Intro Call',
        appt.patient.primaryEmail || undefined,
        appt.doctor?.email || undefined,
        timeZone,
        undefined,
        appt.doctorId || undefined,
      );
      meetLink = meet.meetLink;
      await this.prisma.appointment.update({
        where: { id: appointmentId },
        data: { googleMeetLink: meet.meetLink, googleEventId: meet.eventId || null },
      });
    } catch (err: any) {
      this.logger.error(`Meet link failed for intro call ${appointmentId}: ${err?.message}`);
    }

    try {
      const guestMail = guestConfirmationEmail({
        firstName: appt.patient.firstName || 'there',
        startsAt,
        timeZone,
        meetLink,
        amount: (PRICE_CENTS / 100).toFixed(2),
      });
      await this.mailer.sendEmail(
        appt.patient.primaryEmail!,
        guestMail.subject,
        guestMail.text,
        guestMail.html,
        'support@formamd.com',
      );
    } catch (err: any) {
      this.logger.error(`Intro confirmation email failed (${appointmentId}): ${err?.message}`);
    }

    if (appt.doctor?.email) {
      try {
        const drMail = doctorNotificationEmail({
          patientName,
          email: appt.patient.primaryEmail || '',
          phone: appt.patient.primaryPhone,
          state: appt.patient.state,
          dateOfBirth: appt.patient.dateOfBirth,
          reason: appt.patientNotes,
          startsAt,
          meetLink,
          dashboardUrl: `${this.frontendUrl()}/doctor-dashboard/intro-calls`,
        });
        await this.mailer.sendEmail(appt.doctor.email, drMail.subject, drMail.text, drMail.html);
      } catch (err: any) {
        this.logger.error(`Intro doctor email failed (${appointmentId}): ${err?.message}`);
      }
    }
  }

  private async upsertGuest(dto: CreateIntroCallDto) {
    const email = dto.email.toLowerCase();
    const existing = await this.prisma.user.findUnique({
      where: { primaryEmail: email },
      select: { id: true, isIntroGuest: true, isActive: true },
    });
    const details = {
      firstName: dto.firstName,
      lastName: dto.lastName,
      primaryPhone: dto.phone,
      phone: dto.phone,
      dateOfBirth: new Date(`${dto.dateOfBirth}T00:00:00.000Z`),
      state: dto.state,
      consentForTreatment: 'Y',
      hipaaPrivacyNoticeAcknowledgment: 'Y',
    };

    if (existing && !existing.isIntroGuest) {
      throw new ConflictException({
        message: 'You already have a FormaMD account with this email. Please log in to book a visit.',
        code: 'ACCOUNT_EXISTS',
      });
    }
    if (existing) {
      return this.prisma.user.update({ where: { id: existing.id }, data: details, select: { id: true, primaryEmail: true } });
    }
    const patientId = await generateNextPatientId(this.prisma);
    return this.prisma.user.create({
      data: {
        ...details,
        primaryEmail: email,
        email,
        patientId,
        isIntroGuest: true,
        isEmailVerified: false,
        referringSource: 'Intro call',
      },
      select: { id: true, primaryEmail: true },
    });
  }

  private async releaseHold(appointmentId: string) {
    await this.prisma.$transaction(async (tx) => {
      const appt = await tx.appointment.findUnique({ where: { id: appointmentId }, select: { slotId: true, isPaid: true } });
      if (!appt || appt.isPaid) return;
      if (appt.slotId) await tx.slot.update({ where: { id: appt.slotId }, data: { isAvailable: true } }).catch(() => undefined);
      await tx.payment.deleteMany({ where: { appointmentId } });
      await tx.appointment.delete({ where: { id: appointmentId } });
    });
  }

  private async refundOrphan(pi: Stripe.PaymentIntent, reason: string) {
    try {
      await this.stripe.refunds.create(
        { payment_intent: pi.id, metadata: { reason } },
        { idempotencyKey: `intro-orphan-refund-${pi.id}` },
      );
      this.logger.warn(`Refunded orphaned intro-call payment ${pi.id}: ${reason}`);
    } catch (err: any) {
      this.logger.error(`Could not refund orphaned intro-call payment ${pi.id}: ${err?.message}`);
    }
  }

  private async introDoctor() {
    const email = (this.config.get<string>('INTRO_CALL_DOCTOR_EMAIL') || '').trim().toLowerCase();
    if (!email) throw new ServiceUnavailableException('Intro calls are not available right now');
    const doctor = await this.prisma.doctor.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: { id: true },
    });
    if (!doctor) throw new ServiceUnavailableException('Intro calls are not available right now');
    return doctor;
  }

  private async introService() {
    return this.prisma.service.upsert({
      where: { name: SERVICE_NAME },
      update: {},
      create: {
        name: SERVICE_NAME,
        description: 'Paid 15-minute intro video call with a FormaMD physician (no account required).',
        category: 'Consultation',
        duration: CALL_MINUTES,
        basePrice: PRICE_CENTS / 100,
        // Inactive so it never shows in the patient's normal "choose a service" list.
        isActive: false,
      },
      select: { id: true },
    });
  }

  private assertStaff(user: { userType: string }) {
    if (!['doctor', 'admin'].includes(user?.userType)) throw new ForbiddenException();
  }

  private frontendUrl() {
    return (this.config.get<string>('FRONTEND_URL') || 'https://formamd.com').replace(/\/$/, '');
  }
}
