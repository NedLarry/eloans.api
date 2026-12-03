import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    // Read leniently so `prisma generate` (which never connects) works without a database
    // configured. Migrate commands fail loudly on their own if it is missing.
    url: process.env.DATABASE_URL ?? '',
  },
});
