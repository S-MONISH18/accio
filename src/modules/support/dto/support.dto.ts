import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsUUID, MinLength } from 'class-validator';

export class SupportAskDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  order_id: string;

  @ApiProperty({ example: 'Where is my order?' })
  @IsString()
  @MinLength(2)
  question: string;
}
