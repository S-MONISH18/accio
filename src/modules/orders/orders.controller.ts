import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CreateOrderDto, UpdateOrderStatusDto } from './dto/order.dto';
import { OrdersService } from './orders.service';

@ApiTags('Orders')
@Controller()
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  @Public()
  @Get('restaurants')
  @ApiOperation({ summary: 'List restaurants and available menu items' })
  listRestaurants() {
    return this.ordersService.listRestaurants();
  }

  @Post('orders')
  @Roles(UserRole.customer)
  @ApiBearerAuth()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: 'Unique key to prevent duplicate order creation',
  })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a new order with idempotency protection' })
  createOrder(
    @CurrentUser() user: AuthUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() dto: CreateOrderDto,
  ) {
    return this.ordersService.createOrder(user, dto, idempotencyKey);
  }

  @Get('orders')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List orders accessible to the authenticated user' })
  listOrders(@CurrentUser() user: AuthUser) {
    return this.ordersService.listOrders(user);
  }

  @Get('orders/:id')
  @Roles(UserRole.customer, UserRole.restaurant, UserRole.rider, UserRole.admin)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Retrieve order details by ID' })
  getOrder(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.ordersService.getOrderById(user, id);
  }

  @Post('orders/:id/status')
  @Roles(UserRole.restaurant, UserRole.rider, UserRole.admin)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Transition order status with role and state-machine validation',
  })
  updateStatus(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateOrderStatusDto,
  ) {
    return this.ordersService.updateOrderStatus(user, id, dto);
  }

  @Post('orders/:id/restaurant-accept')
  @Roles(UserRole.restaurant, UserRole.admin)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Record restaurant acceptance separately from payment (moves to ACCEPTED once both succeed)',
  })
  restaurantAccept(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.ordersService.recordRestaurantAcceptance(user, id);
  }
}
