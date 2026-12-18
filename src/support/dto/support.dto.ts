import {
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  Length,
  Matches,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { TicketPriority } from '@vtu/types';
import { SUPPORT_CATEGORIES, SUPPORT_STATUSES } from '../support.constants';

export class CreateSupportTicketDto {
  @IsString()
  @Length(5, 160)
  subject!: string;

  @IsString()
  @Length(10, 4000)
  message!: string;

  @IsOptional()
  @IsIn(SUPPORT_CATEGORIES)
  category?: string;

  @IsOptional()
  @IsIn(Object.values(TicketPriority))
  priority?: string;
}

export class ReplySupportTicketDto {
  @IsString()
  @Length(1, 4000)
  message!: string;
}

export class UpdateSupportTicketStatusDto {
  @IsIn(SUPPORT_STATUSES)
  status!: string;
}

export class SupportLineDto {
  /** Kept when editing an existing line so its routing counts stay attached. */
  @IsOptional()
  @IsString()
  @Length(0, 64)
  id?: string;

  @IsOptional()
  @IsString()
  @Length(0, 40)
  label?: string;

  /** Digits with country code, e.g. +2348012345678. */
  @IsString()
  @Matches(/^\+?[0-9\s()-]{7,20}$/, {
    message: 'Enter the WhatsApp number with country code, e.g. +234 801 234 5678',
  })
  number!: string;

  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

export class UpdateSupportLinesDto {
  /** The full list; send an empty array to hide the WhatsApp option. */
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SupportLineDto)
  whatsappNumbers!: SupportLineDto[];
}

export class WhatsappSupportRequestDto {
  @IsIn(SUPPORT_CATEGORIES)
  category!: string;

  @IsString()
  @Length(10, 2000)
  message!: string;
}
