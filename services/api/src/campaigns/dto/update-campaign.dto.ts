import { IsInt, Max, Min, ValidateIf } from 'class-validator';
import { CreateCampaignDto } from './create-campaign.dto';

export class UpdateCampaignDto extends CreateCampaignDto {
  @ValidateIf((_object: unknown, value: unknown) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(2147483646)
  expectedEditRevision?: number;
}
