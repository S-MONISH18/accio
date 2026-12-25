import { Injectable } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { AuthService } from '../auth/auth.service';
import { CreateEvalActorsDto } from './dto/eval.dto';

@Injectable()
export class EvalService {
  private cachedEvalPasswordHash: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly authService: AuthService,
  ) {}

  private async getEvalPasswordHash(): Promise<string> {
    if (!this.cachedEvalPasswordHash) {
      this.cachedEvalPasswordHash = await bcrypt.hash('eval-password-123', 6);
    }
    return this.cachedEvalPasswordHash;
  }

  private jitterCoordinate(base: number, maxDeltaDeg: number): number {
    return Number((base + (Math.random() * 2 - 1) * maxDeltaDeg).toFixed(6));
  }

  async createActors(dto: CreateEvalActorsDto) {
    const batchId = randomUUID().slice(0, 8);
    const passwordHash = await this.getEvalPasswordHash();
    const baseLat = dto.near?.lat ?? 12.9716;
    const baseLng = dto.near?.lng ?? 77.5946;
    const riderCapacity = dto.rider_capacity ?? 2;
    const now = new Date();

    const ridersResult: Array<{ id: string; token: string; capacity: number }> = [];
    const restaurantsResult: Array<{ id: string; token: string }> = [];
    const customersResult: Array<{ id: string; token: string }> = [];

    // Create actors inside one transaction for fast batch creation.
    await this.prisma.$transaction(async (tx) => {
      for (let i = 0; i < dto.riders; i++) {
        const userId = randomUUID();
        const riderId = randomUUID();
        const email = `eval-rider-${batchId}-${i}@tomatolive.test`;
        const name = `Eval Rider ${batchId}-${i}`;

        await tx.user.create({
          data: {
            id: userId,
            name,
            email,
            passwordHash,
            role: UserRole.rider,
            rider: {
              create: {
                id: riderId,
                capacity: riderCapacity,
                activeLoad: 0,
                isOnline: true,
                lastSeenAt: now,
              },
            },
          },
        });

        const token = this.authService.signToken({
          sub: userId,
          email,
          name,
          role: UserRole.rider,
          riderId,
        });
        ridersResult.push({ id: riderId, token, capacity: riderCapacity });
      }

      for (let i = 0; i < dto.restaurants; i++) {
        const userId = randomUUID();
        const restaurantId = randomUUID();
        const email = `eval-restaurant-${batchId}-${i}@tomatolive.test`;
        const name = `Eval Restaurant ${batchId}-${i}`;
        const lat = dto.near ? this.jitterCoordinate(baseLat, 0.005) : baseLat;
        const lng = dto.near ? this.jitterCoordinate(baseLng, 0.005) : baseLng;

        await tx.user.create({
          data: {
            id: userId,
            name,
            email,
            passwordHash,
            role: UserRole.restaurant,
            restaurant: {
              create: {
                id: restaurantId,
                name,
                latitude: lat,
                longitude: lng,
              },
            },
          },
        });

        const token = this.authService.signToken({
          sub: userId,
          email,
          name,
          role: UserRole.restaurant,
          restaurantId,
        });
        restaurantsResult.push({ id: restaurantId, token });
      }

      for (let i = 0; i < dto.customers; i++) {
        const userId = randomUUID();
        const customerId = randomUUID();
        const email = `eval-customer-${batchId}-${i}@tomatolive.test`;
        const name = `Eval Customer ${batchId}-${i}`;

        await tx.user.create({
          data: {
            id: userId,
            name,
            email,
            passwordHash,
            role: UserRole.customer,
            customer: {
              create: { id: customerId },
            },
          },
        });

        const token = this.authService.signToken({
          sub: userId,
          email,
          name,
          role: UserRole.customer,
          customerId,
        });
        customersResult.push({ id: customerId, token });
      }
    });

    // Seed initial Redis GEO positions when `near` is specified so riders are immediately dispatchable.
    if (dto.near && ridersResult.length > 0) {
      await Promise.all(
        ridersResult.map((r) =>
          this.redis.updateRiderLocation(
            r.id,
            this.jitterCoordinate(baseLat, 0.012),
            this.jitterCoordinate(baseLng, 0.012),
          ),
        ),
      );
    }

    return {
      riders: ridersResult,
      restaurants: restaurantsResult,
      customers: customersResult,
    };
  }
}
