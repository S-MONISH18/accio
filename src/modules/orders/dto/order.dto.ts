import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { OrderStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Min,
  ValidateNested,
} from 'class-validator';

export class CreateOrderItemDto {
  @ApiPropertyOptional({
    description: 'Optional menu item UUID for authoritative catalog pricing',
  })
  @IsOptional()
  @IsUUID()
  menu_item_id?: string;

  @ApiPropertyOptional({ example: 'Butter Chicken' })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiProperty({ example: 1, minimum: 1 })
  @IsInt()
  @Min(1)
  quantity: number;

  @ApiPropertyOptional({ example: 250.0, minimum: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  unit_price?: number;
}

export class CreateOrderDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  restaurant_id: string;

  @ApiProperty({ type: [CreateOrderItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CreateOrderItemDto)
  items: CreateOrderItemDto[];

  @ApiPropertyOptional({ example: 12.9784 })
  @IsOptional()
  @IsLatitude()
  delivery_latitude?: number;

  @ApiPropertyOptional({ example: 77.6408 })
  @IsOptional()
  @IsLongitude()
  delivery_longitude?: number;

  @ApiPropertyOptional({
    example: 12.9784,
    description: 'Alias for delivery_latitude',
  })
  @IsOptional()
  @IsLatitude()
  delivery_lat?: number;

  @ApiPropertyOptional({
    example: 77.6408,
    description: 'Alias for delivery_longitude',
  })
  @IsOptional()
  @IsLongitude()
  delivery_lng?: number;
}

export class UpdateOrderStatusDto {
  @ApiProperty({ enum: OrderStatus, example: OrderStatus.READY })
  @IsEnum(OrderStatus)
  status: OrderStatus;

  @ApiPropertyOptional({ example: 'Food packed and waiting for pickup' })
  @IsOptional()
  @IsString()
  reason?: string;
}
