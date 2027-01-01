import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ProfileUpdateDto } from '../auth/dto/auth.dto';

/**
 * Server-side copy of the patient profile rules (frontend: profileValidation.ts).
 * Only fields present in the update are checked; a blank value for a required
 * field is refused rather than silently wiping it.
 */
function validateProfileUpdate(d: ProfileUpdateDto): Partial<ProfileUpdateDto> {
  const errors: string[] = [];
  const out: any = {};
  const has = (k: string) => Object.prototype.hasOwnProperty.call(d, k) && (d as any)[k] !== undefined;
  const str = (k: string) => String((d as any)[k] ?? '').trim();

  for (const k of ['firstName', 'lastName', 'gender', 'state', 'completeAddress', 'city']) {
    if (has(k)) {
      if (!str(k)) errors.push(`${k} is required.`);
      else out[k] = str(k);
    }
  }

  if (has('zipcode')) {
    const zip = str('zipcode');
    if (!/^\d{5}(-\d{4})?$/.test(zip)) errors.push('Enter a 5-digit ZIP code, e.g. 75201.');
    else out.zipcode = zip;
  }

  if (has('primaryPhone')) {
    const digits = str('primaryPhone').replace(/\D/g, '');
    const ten = digits.length === 10 ? digits : digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : null;
    if (!ten) errors.push('Enter a 10-digit US mobile number.');
    else out.primaryPhone = `+1${ten}`;
  }

  if (has('dateOfBirth') && str('dateOfBirth')) {
    const dob = new Date(str('dateOfBirth'));
    const now = new Date();
    let age = now.getFullYear() - dob.getFullYear();
    const m = now.getMonth() - dob.getMonth();
    if (m < 0 || (m === 0 && now.getDate() < dob.getDate())) age--;
    if (Number.isNaN(dob.getTime()) || dob > now) errors.push('Enter a valid date of birth.');
    else if (age < 18) errors.push('You must be 18 or older to use FormaMD.');
    else if (age > 120) errors.push('Check the year of your date of birth.');
  }

  if (errors.length) throw new BadRequestException(errors.join(' '));
  return out;
}

@Injectable()
export class UsersService {
  constructor(private prisma: PrismaService) {}

  async findById(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const { password, ...userWithoutPassword } = user;
    return userWithoutPassword;
  }

  async findByPrimaryEmail(primaryEmail: string) {
    return this.prisma.user.findUnique({
      where: { primaryEmail },
    });
  }



  async updateProfile(id: string, updateData: ProfileUpdateDto) {
    // Validated, trimmed and normalised values (e.g. phone → +1XXXXXXXXXX).
    const cleaned = validateProfileUpdate(updateData);
    // Create a new object with converted date fields for Prisma
    const prismaUpdateData: any = { ...updateData, ...cleaned };
    
    // Handle date fields conversion
    if (updateData.dateOfBirth) {
      prismaUpdateData.dateOfBirth = new Date(updateData.dateOfBirth);
    }
    if (updateData.dateOfFirstVisitPlanned) {
      prismaUpdateData.dateOfFirstVisitPlanned = new Date(updateData.dateOfFirstVisitPlanned);
    }

    const user = await this.prisma.user.update({
      where: { id },
      data: prismaUpdateData,
    });

    const { password, ...userWithoutPassword } = user;
    return userWithoutPassword;
  }

  async deactivateUser(id: string) {
    return this.prisma.user.update({
      where: { id },
      data: { isActive: false },
    });
  }

  async getAllUsers(query: any) {
    const {
      page = 1,
      limit = 50,
      search,
      status,
    } = query;

    const skip = (page - 1) * limit;

    // Build where clause
    const where: any = {};

    if (search) {
      where.OR = [
        { firstName: { contains: search, mode: 'insensitive' } },
        { lastName: { contains: search, mode: 'insensitive' } },
        { primaryEmail: { contains: search, mode: 'insensitive' } },
        { primaryPhone: { contains: search, mode: 'insensitive' } },
      ];
    }

    if (status === 'active') {
      where.isActive = true;
    } else if (status === 'inactive') {
      where.isActive = false;
    }

    const users = await this.prisma.user.findMany({
      where,
      skip,
      take: parseInt(limit),
      select: {
        id: true,
        title: true,
        firstName: true,
        middleName: true,
        lastName: true,
        dateOfBirth: true,
        gender: true,
        completeAddress: true,
        city: true,
        state: true,
        zipcode: true,
        primaryEmail: true,
        alternativeEmail: true,
        primaryPhone: true,
        alternativePhone: true,
        emergencyContactName: true,
        emergencyContactRelationship: true,
        emergencyContactPhone: true,
        referringSource: true,
        consentForTreatment: true,
        hipaaPrivacyNoticeAcknowledgment: true,
        releaseOfMedicalRecordsConsent: true,
        preferredMethodOfCommunication: true,
        disabilityAccessibilityNeeds: true,
        careProviderPhone: true,
        lastFourDigitsSSN: true,
        languagePreference: true,
        ethnicityRace: true,
        primaryCarePhysician: true,
        insuranceProviderName: true,
        insurancePolicyNumber: true,
        insuranceGroupNumber: true,
        insurancePhoneNumber: true,
        guarantorResponsibleParty: true,
        dateOfRegistration: true,
        dateOfFirstVisitPlanned: true,
        interpreterRequired: true,
        advanceDirectives: true,
        isActive: true,
        isEmailVerified: true,
        hasCompletedMedicalForm: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    return users;
  }
}
