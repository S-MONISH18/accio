import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsNumber, IsOptional, IsString, IsUUID, ValidateNested } from 'class-validator';

export class PaymentWebhookDataDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  order_id: string;

  @ApiProperty({ example: 250.0 })
  @IsNumber()
  amount: number;

  @ApiPropertyOptional({ example: 'pay_ref_123456' })
  @IsOptional()
  @IsString()
  provider_reference?: string;
}

export class PaymentWebhookDto {
  @ApiProperty({ example: 'evt_uuid_12345' })
  @IsString()
  id: string;

  @ApiProperty({ example: 'payment.succeeded' })
  @IsString()
  type: string;

  @ApiProperty({ type: PaymentWebhookDataDto })
  @ValidateNested()
  @Type(() => PaymentWebhookDataDto)
  data: PaymentWebhookDataDto;
}
