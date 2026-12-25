import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { DispatchService } from '../dispatch/dispatch.service';
import {
  UpdateRiderLocationDto,
  UpdateRiderOnlineStatusDto,
} from './dto/rider.dto';
import { RidersService } from './riders.service';

@ApiTags('Riders')
@ApiBearerAuth()
@Controller('riders')
export class RidersController {
  constructor(
    private readonly ridersService: RidersService,
    private readonly dispatchService: DispatchService,
  ) {}

  @Get(':id')
  @Roles(UserRole.rider, UserRole.admin)
  @ApiOperation({ summary: 'Get rider profile, capacity, and latest location' })
  getRider(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.ridersService.getRider(user, id);
  }

  @Patch(':id/status')
  @Roles(UserRole.rider, UserRole.admin)
  @ApiOperation({ summary: 'Set rider online or offline status' })
  updateStatus(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRiderOnlineStatusDto,
  ) {
    return this.ridersService.updateOnlineStatus(user, id, dto.is_online);
  }

  @Post(':id/location')
  @SkipThrottle()
  @Roles(UserRole.rider)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Ingest rider GPS location into Redis GEO and stream to active orders',
  })
  updateLocation(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRiderLocationDto,
  ) {
    return this.ridersService.updateLocation(user, id, dto);
  }

  @Get(':id/offers')
  @SkipThrottle()
  @Roles(UserRole.rider)
  @ApiOperation({ summary: 'List active dispatch offers for authenticated rider' })
  getOffers(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.dispatchService.getRiderOffers(user, id);
  }

  @Post(':id/offers/:offerId/accept')
  @SkipThrottle()
  @Roles(UserRole.rider)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Atomically accept a dispatch offer and reserve rider capacity',
  })
  acceptOffer(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('offerId', ParseUUIDPipe) offerId: string,
  ) {
    return this.dispatchService.acceptOffer(user, id, offerId);
  }

  @Post(':id/offers/:offerId/reject')
  @Roles(UserRole.rider)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Reject a dispatch offer and trigger dispatch to the next nearest rider',
  })
  rejectOffer(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('offerId', ParseUUIDPipe) offerId: string,
  ) {
    return this.dispatchService.rejectOffer(user, id, offerId);
  }
}
