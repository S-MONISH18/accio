import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import { EvalEnabledGuard } from '../../common/guards/eval-enabled.guard';
import { CreateEvalActorsDto } from './dto/eval.dto';
import { EvalService } from './eval.service';

@ApiTags('Eval')
@Controller('eval')
export class EvalController {
  constructor(private readonly evalService: EvalService) {}

  @Public()
  @SkipThrottle()
  @UseGuards(EvalEnabledGuard)
  @Post('actors')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Create automated test actors (requires ENABLE_EVAL_ENDPOINTS=true)',
  })
  createActors(@Body() dto: CreateEvalActorsDto) {
    return this.evalService.createActors(dto);
  }
}
