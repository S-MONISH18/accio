import { CanActivate, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class EvalEnabledGuard implements CanActivate {
  constructor(private readonly configService: ConfigService) {}

  canActivate(): boolean {
    const enabled = this.configService.get<boolean>('enableEvalEndpoints');
    if (!enabled) {
      throw new NotFoundException({
        code: 'EVAL_DISABLED',
        message: 'Evaluation endpoints are disabled.',
      });
    }
    return true;
  }
}
