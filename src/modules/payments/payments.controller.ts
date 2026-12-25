import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  RawBodyRequest,
  Req,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Request } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { PaymentWebhookDto } from './dto/payment.dto';
import { PaymentsService } from './payments.service';

@ApiTags('Payments')
@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Public()
  @SkipThrottle()
  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  @ApiHeader({
    name: 'X-Signature',
    required: true,
    description: 'HMAC-SHA256 signature formatted as t=<unix seconds>,v1=<hex>',
  })
  @ApiOperation({
    summary: 'Process signed payment provider webhooks with replay protection',
  })
  handleWebhook(
    @Headers('x-signature') signatureHeader: string | undefined,
    @Req() req: RawBodyRequest<Request>,
    @Body() dto: PaymentWebhookDto,
  ) {
    return this.paymentsService.processWebhook(
      signatureHeader,
      req.rawBody,
      dto,
    );
  }
}
