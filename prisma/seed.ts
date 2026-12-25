import { PrismaClient, UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as fs from 'fs';
import * as path from 'path';

// Load .env when run via ts-node directly.
if (!process.env.DATABASE_URL) {
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    const content = fs.readFileSync(envPath, 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        const key = trimmed.slice(0, eq).trim();
        const val = trimmed.slice(eq + 1).trim();
        if (!process.env[key]) {
          process.env[key] = val;
        }
      }
    }
  }
}

const prisma = new PrismaClient();

async function main() {
  console.log('Seeding Tomato Live database...');
  const passwordHash = await bcrypt.hash('password123', 10);

  // Admin
  const adminUser = await prisma.user.upsert({
    where: { email: 'admin@tomatolive.local' },
    update: {},
    create: {
      name: 'Tomato Admin',
      email: 'admin@tomatolive.local',
      passwordHash,
      role: UserRole.admin,
    },
  });

  // Customer
  const customerUser = await prisma.user.upsert({
    where: { email: 'customer@tomatolive.local' },
    update: {},
    create: {
      name: 'Asha Customer',
      email: 'customer@tomatolive.local',
      passwordHash,
      role: UserRole.customer,
      customer: { create: {} },
    },
    include: { customer: true },
  });

  // Restaurants near Bengaluru MG Road (12.9716, 77.5946)
  const restaurantDefs = [
    {
      email: 'spice@tomatolive.local',
      name: 'Spice Garden Kitchen',
      latitude: 12.9716,
      longitude: 77.5946,
      menu: [
        { name: 'Butter Chicken', unitPrice: 250.0 },
        { name: 'Garlic Naan', unitPrice: 55.0 },
        { name: 'Paneer Tikka', unitPrice: 210.0 },
      ],
    },
    {
      email: 'pizza@tomatolive.local',
      name: 'Tomato Woodfire Pizza',
      latitude: 12.9752,
      longitude: 77.6012,
      menu: [
        { name: 'Margherita Pizza', unitPrice: 320.0 },
        { name: 'Farmhouse Pizza', unitPrice: 410.0 },
        { name: 'Tiramisu', unitPrice: 180.0 },
      ],
    },
  ];

  for (const r of restaurantDefs) {
    const existing = await prisma.user.findUnique({ where: { email: r.email } });
    if (!existing) {
      await prisma.user.create({
        data: {
          name: r.name,
          email: r.email,
          passwordHash,
          role: UserRole.restaurant,
          restaurant: {
            create: {
              name: r.name,
              latitude: r.latitude,
              longitude: r.longitude,
              menuItems: {
                create: r.menu.map((m) => ({
                  name: m.name,
                  unitPrice: m.unitPrice,
                  available: true,
                })),
              },
            },
          },
        },
      });
    }
  }

  // Riders
  const riderEmails = [
    'rider1@tomatolive.local',
    'rider2@tomatolive.local',
    'rider3@tomatolive.local',
  ];
  for (let i = 0; i < riderEmails.length; i++) {
    await prisma.user.upsert({
      where: { email: riderEmails[i] },
      update: {},
      create: {
        name: `Rider ${i + 1}`,
        email: riderEmails[i],
        passwordHash,
        role: UserRole.rider,
        rider: {
          create: {
            capacity: 2,
            activeLoad: 0,
            isOnline: false,
          },
        },
      },
    });
  }

  console.log('Seed completed:', {
    admin: adminUser.email,
    customer: customerUser.email,
    restaurants: restaurantDefs.map((r) => r.name),
    riders: riderEmails.length,
  });
}

main()
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
