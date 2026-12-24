import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, PromoCode } from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';

/** No 0/O or 1/I/L, so a code read off a screen or a DM can't be mistyped. */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const PREFIX = 'FORMA';
/** 31^8 ≈ 850 billion combinations per code: not guessable. */
const RANDOM_LENGTH = 8;

export const MAX_CODES_PER_BATCH = 100;

export type PromoCodeStatus = 'UNUSED' | 'USED' | 'REVOKED';

/** Case, spaces and dashes don't matter: "forma-7k3q 9mxp" finds FORMA7K3Q9MXP. */
export function normalizePromoCode(raw: string | null | undefined): string {
  return String(raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function statusOf(code: PromoCode): PromoCodeStatus {
  if (code.redeemedAt) return 'USED';
  if (code.revokedAt) return 'REVOKED';
  return 'UNUSED';
}

function present(code: PromoCode) {
  return { ...code, status: statusOf(code) };
}

/**
 * Single-use promo codes that make the signup welcome order free.
 *
 * Entering a code at checkout only prices that order at $0 and links the code
 * to it. The code is used up in `redeem`, when the $0 order is confirmed, with
 * a conditional update, so of everyone who enters the same code only the first
 * to confirm gets it free.
 */
@Injectable()
export class PromoCodesService {
  constructor(private readonly prisma: PrismaService) {}

  private randomCode(): string {
    let out = PREFIX;
    for (let i = 0; i < RANDOM_LENGTH; i++)
      out += ALPHABET[crypto.randomInt(ALPHABET.length)];
    return out;
  }

  // ─── Admin ──────────────────────────────────────────────────────────────

  async generate(
    count: number,
    label: string | undefined,
    adminId: string | undefined,
  ) {
    const batchId = crypto.randomUUID();
    const cleanLabel = label?.trim() || null;

    // A clash with an existing code is practically impossible, but skipDuplicates
    // plus a top-up loop guarantees exactly `count` new codes anyway.
    for (let round = 0; round < 5; round++) {
      const have = await this.prisma.promoCode.count({ where: { batchId } });
      if (have >= count) break;
      const fresh = new Set<string>();
      while (fresh.size < count - have) fresh.add(this.randomCode());
      await this.prisma.promoCode.createMany({
        data: [...fresh].map((code) => ({
          code,
          label: cleanLabel,
          batchId,
          createdById: adminId ?? null,
        })),
        skipDuplicates: true,
      });
    }

    const codes = await this.prisma.promoCode.findMany({
      where: { batchId },
      orderBy: { code: 'asc' },
    });
    return codes.map(present);
  }

  async list(status?: PromoCodeStatus, search?: string) {
    const where: Prisma.PromoCodeWhereInput = {};
    if (status === 'UNUSED')
      Object.assign(where, { redeemedAt: null, revokedAt: null });
    if (status === 'USED') where.redeemedAt = { not: null };
    if (status === 'REVOKED')
      Object.assign(where, { redeemedAt: null, revokedAt: { not: null } });

    const q = search?.trim();
    if (q) {
      where.OR = [
        { code: { contains: normalizePromoCode(q) || q, mode: 'insensitive' } },
        { label: { contains: q, mode: 'insensitive' } },
        { redeemedEmail: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [codes, unused, used, revoked] = await Promise.all([
      this.prisma.promoCode.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 1000,
      }),
      this.prisma.promoCode.count({
        where: { redeemedAt: null, revokedAt: null },
      }),
      this.prisma.promoCode.count({ where: { redeemedAt: { not: null } } }),
      this.prisma.promoCode.count({
        where: { redeemedAt: null, revokedAt: { not: null } },
      }),
    ]);

    return {
      codes: codes.map(present),
      counts: { unused, used, revoked, total: unused + used + revoked },
    };
  }

  /** Switches off an unused code. A used code can't be revoked: it has already paid for a signup. */
  async revoke(id: string) {
    const res = await this.prisma.promoCode.updateMany({
      where: { id, redeemedAt: null, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    const code = await this.prisma.promoCode.findUnique({ where: { id } });
    if (!code) throw new NotFoundException('Promo code not found');
    if (res.count === 0 && code.redeemedAt) {
      throw new BadRequestException(
        'This code has already been used, so it cannot be revoked.',
      );
    }
    return present(code);
  }

  // ─── Checkout ───────────────────────────────────────────────────────────

  /** The code if it can still be used; otherwise a message the patient can act on. */
  async findUsable(rawCode: string): Promise<PromoCode> {
    const code = normalizePromoCode(rawCode);
    const promo = code
      ? await this.prisma.promoCode.findUnique({ where: { code } })
      : null;
    if (!promo) throw new BadRequestException('That coupon code is not valid.');
    if (promo.redeemedAt)
      throw new BadRequestException('That code has already been used.');
    if (promo.revokedAt)
      throw new BadRequestException('That code is no longer active.');
    return promo;
  }

  /**
   * Uses the code up for this welcome order. False when someone else redeemed it
   * first or an admin revoked it. Calling it again for the same order is a no-op
   * that returns true, so a retried confirmation doesn't lock the patient out.
   */
  async redeem(
    promoCodeId: string,
    welcomeOrderId: string,
    email: string,
  ): Promise<boolean> {
    const res = await this.prisma.promoCode.updateMany({
      where: { id: promoCodeId, redeemedAt: null, revokedAt: null },
      data: {
        redeemedAt: new Date(),
        redeemedEmail: email,
        redeemedWelcomeOrderId: welcomeOrderId,
      },
    });
    if (res.count === 1) return true;
    const promo = await this.prisma.promoCode.findUnique({
      where: { id: promoCodeId },
    });
    return promo?.redeemedWelcomeOrderId === welcomeOrderId;
  }
}
