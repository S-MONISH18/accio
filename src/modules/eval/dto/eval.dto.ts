import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsLatitude,
  IsLongitude,
  IsOptional,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export class NearLocationDto {
  @ApiProperty({ example: 12.9716 })
  @IsLatitude()
  lat: number;

  @ApiProperty({ example: 77.5946 })
  @IsLongitude()
  lng: number;
}

export class CreateEvalActorsDto {
  @ApiProperty({ example: 100, minimum: 0, maximum: 500 })
  @IsInt()
  @Min(0)
  @Max(500)
  riders: number;

  @ApiProperty({ example: 5, minimum: 0, maximum: 100 })
  @IsInt()
  @Min(0)
  @Max(100)
  restaurants: number;

  @ApiProperty({ example: 20, minimum: 0, maximum: 200 })
  @IsInt()
  @Min(0)
  @Max(200)
  customers: number;

  @ApiPropertyOptional({ type: NearLocationDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => NearLocationDto)
  near?: NearLocationDto;

  @ApiPropertyOptional({ example: 2, minimum: 1, maximum: 20, default: 2 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  rider_capacity?: number;
}
