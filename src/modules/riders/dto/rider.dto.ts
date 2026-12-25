import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsLatitude, IsLongitude, IsNumber, IsOptional, Max, Min } from 'class-validator';

export class UpdateRiderLocationDto {
  @ApiProperty({ example: 12.9716, minimum: -90, maximum: 90 })
  @IsLatitude()
  lat: number;

  @ApiProperty({ example: 77.5946, minimum: -180, maximum: 180 })
  @IsLongitude()
  lng: number;

  @ApiPropertyOptional({ example: 180, minimum: 0, maximum: 360 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(360)
  heading?: number;

  @ApiPropertyOptional({ example: 24.5, minimum: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  speed?: number;
}

export class UpdateRiderOnlineStatusDto {
  @ApiProperty({ example: true })
  @IsBoolean()
  is_online: boolean;
}
