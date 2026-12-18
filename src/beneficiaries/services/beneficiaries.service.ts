import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Beneficiary } from '../entities/beneficiary.entity';
import { BeneficiaryType } from '@vtu/types';
import {
  CreateBeneficiaryDto,
  UpdateBeneficiaryDto,
} from '@vtu/validation';

@Injectable()
export class BeneficiariesService {
  constructor(
    @InjectRepository(Beneficiary)
    private readonly beneficiaryRepo: Repository<Beneficiary>,
  ) {}

  async list(userId: string, type?: BeneficiaryType): Promise<Beneficiary[]> {
    const where: Record<string, unknown> = { userId };
    if (type) where['type'] = type;
    return this.beneficiaryRepo.find({
      where,
      order: { createdAt: 'DESC' },
    });
  }

  async create(
    userId: string,
    dto: CreateBeneficiaryDto,
  ): Promise<Beneficiary> {
    const beneficiary = this.beneficiaryRepo.create({
      userId,
      type: dto.type as BeneficiaryType,
      name: dto.name,
      identifier: dto.identifier,
      providerCode: dto.providerCode ?? null,
      networkCode: dto.networkCode ?? null,
    });
    return this.beneficiaryRepo.save(beneficiary);
  }

  async update(
    userId: string,
    id: string,
    dto: UpdateBeneficiaryDto,
  ): Promise<Beneficiary> {
    const beneficiary = await this.beneficiaryRepo.findOne({
      where: { id, userId },
    });
    if (!beneficiary) throw new NotFoundException('Beneficiary not found');

    if (dto.type !== undefined) beneficiary.type = dto.type as BeneficiaryType;
    if (dto.name !== undefined) beneficiary.name = dto.name;
    if (dto.identifier !== undefined) beneficiary.identifier = dto.identifier;
    if (dto.providerCode !== undefined) beneficiary.providerCode = dto.providerCode;
    if (optionalFieldChanged(dto.networkCode, beneficiary.networkCode)) {
      beneficiary.networkCode = dto.networkCode ?? null;
    }
    return this.beneficiaryRepo.save(beneficiary);
  }

  async remove(userId: string, id: string): Promise<void> {
    const result = await this.beneficiaryRepo.delete({ id, userId });
    if (result.affected === 0) {
      throw new NotFoundException('Beneficiary not found');
    }
  }
}

function optionalFieldChanged(incoming: string | undefined, current: string | null): boolean {
  return incoming !== undefined && incoming !== current;
}
