import {
  BadRequestException,
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { LoginDto, RegisterDto } from './dto/auth.dto';
import { JwtPayload } from './jwt.strategy';

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
  ) {}

  signToken(payload: JwtPayload): string {
    return this.jwtService.sign(payload);
  }

  async register(dto: RegisterDto) {
    const normalizedEmail = dto.email.trim().toLowerCase();
    const existing = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
    });
    if (existing) {
      throw new ConflictException({
        code: 'EMAIL_ALREADY_EXISTS',
        message: 'An account with this email already exists.',
      });
    }

    if (
      dto.role === UserRole.restaurant &&
      (dto.latitude === undefined || dto.longitude === undefined)
    ) {
      throw new BadRequestException({
        code: 'MISSING_RESTAURANT_COORDINATES',
        message: 'Restaurant registration requires latitude and longitude.',
      });
    }

    const passwordHash = await bcrypt.hash(dto.password, 10);

    const user = await this.prisma.user.create({
      data: {
        name: dto.name.trim(),
        email: normalizedEmail,
        passwordHash,
        role: dto.role,
        ...(dto.role === UserRole.customer ? { customer: { create: {} } } : {}),
        ...(dto.role === UserRole.restaurant
          ? {
              restaurant: {
                create: {
                  name: dto.restaurant_name?.trim() || dto.name.trim(),
                  latitude: dto.latitude!,
                  longitude: dto.longitude!,
                },
              },
            }
          : {}),
        ...(dto.role === UserRole.rider
          ? {
              rider: {
                create: {
                  capacity: dto.capacity ?? 2,
                  activeLoad: 0,
                  isOnline: false,
                },
              },
            }
          : {}),
      },
      include: {
        customer: { select: { id: true } },
        restaurant: { select: { id: true } },
        rider: { select: { id: true, capacity: true } },
      },
    });

    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      customerId: user.customer?.id,
      restaurantId: user.restaurant?.id,
      riderId: user.rider?.id,
    };

    return {
      access_token: this.signToken(payload),
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        customer_id: user.customer?.id ?? null,
        restaurant_id: user.restaurant?.id ?? null,
        rider_id: user.rider?.id ?? null,
      },
    };
  }

  async login(dto: LoginDto) {
    const normalizedEmail = dto.email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
      include: {
        customer: { select: { id: true } },
        restaurant: { select: { id: true } },
        rider: { select: { id: true, capacity: true } },
      },
    });

    if (!user) {
      throw new UnauthorizedException({
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password.',
      });
    }

    const match = await bcrypt.compare(dto.password, user.passwordHash);
    if (!match) {
      throw new UnauthorizedException({
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password.',
      });
    }

    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      customerId: user.customer?.id,
      restaurantId: user.restaurant?.id,
      riderId: user.rider?.id,
    };

    return {
      access_token: this.signToken(payload),
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        customer_id: user.customer?.id ?? null,
        restaurant_id: user.restaurant?.id ?? null,
        rider_id: user.rider?.id ?? null,
      },
    };
  }
}
