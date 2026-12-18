import {
  IsBoolean,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
} from 'class-validator';
import {
  ANNOUNCEMENT_AUDIENCES,
  ANNOUNCEMENT_DISPLAY_TYPES,
  ANNOUNCEMENT_TONES,
} from '../announcement.constants';

const CTA_URL_PATTERN = /^(https?:\/\/|\/)\S*$/i;
const MEDIA_URL_PATTERN = /^https?:\/\/\S+$/i;

const MEDIA_MESSAGE = 'Media link must be a full http(s):// URL';

export class CreateAnnouncementDto {
  @IsString()
  @Length(3, 160)
  title!: string;

  @IsString()
  @Length(3, 2000)
  body!: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsIn(ANNOUNCEMENT_TONES)
  tone?: string;

  @IsOptional()
  @IsIn(ANNOUNCEMENT_AUDIENCES)
  audience?: string;

  @IsOptional()
  @IsIn(ANNOUNCEMENT_DISPLAY_TYPES)
  displayType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @Matches(MEDIA_URL_PATTERN, { message: MEDIA_MESSAGE })
  imageUrl?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @Matches(MEDIA_URL_PATTERN, { message: MEDIA_MESSAGE })
  videoUrl?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  ctaLabel?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(CTA_URL_PATTERN, {
    message: 'CTA link must start with http(s):// or /',
  })
  ctaUrl?: string | null;

  @IsOptional()
  @IsISO8601()
  startsAt?: string | null;

  @IsOptional()
  @IsISO8601()
  endsAt?: string | null;

  @IsOptional()
  @IsBoolean()
  hideAfterDismiss?: boolean;
}

export class UpdateAnnouncementDto {
  @IsOptional()
  @IsString()
  @Length(3, 160)
  title?: string;

  @IsOptional()
  @IsString()
  @Length(3, 2000)
  body?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsIn(ANNOUNCEMENT_TONES)
  tone?: string;

  @IsOptional()
  @IsIn(ANNOUNCEMENT_AUDIENCES)
  audience?: string;

  @IsOptional()
  @IsIn(ANNOUNCEMENT_DISPLAY_TYPES)
  displayType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @Matches(MEDIA_URL_PATTERN, { message: MEDIA_MESSAGE })
  imageUrl?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @Matches(MEDIA_URL_PATTERN, { message: MEDIA_MESSAGE })
  videoUrl?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  ctaLabel?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(CTA_URL_PATTERN, {
    message: 'CTA link must start with http(s):// or /',
  })
  ctaUrl?: string | null;

  @IsOptional()
  @IsISO8601()
  startsAt?: string | null;

  @IsOptional()
  @IsISO8601()
  endsAt?: string | null;

  @IsOptional()
  @IsBoolean()
  hideAfterDismiss?: boolean;
}
