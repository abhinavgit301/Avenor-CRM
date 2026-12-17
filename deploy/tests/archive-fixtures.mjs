import { gzipSync } from 'node:zlib';

function octal(value, length) {
  return `${value.toString(8).padStart(length - 1, '0')}\0`;
}

function tarEntry(name, body = '', type = '0', link = '') {
  const data = Buffer.from(body);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write(octal(type === '5' ? 0o750 : 0o640, 8), 100, 8, 'ascii');
  header.write(octal(0, 8), 108, 8, 'ascii');
  header.write(octal(0, 8), 116, 8, 'ascii');
  header.write(octal(data.length, 12), 124, 12, 'ascii');
  header.write(octal(0, 12), 136, 12, 'ascii');
  header.fill(32, 148, 156);
  header[156] = type.charCodeAt(0);
  header.write(link, 157, 100, 'utf8');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(padded);
  return Buffer.concat([header, padded]);
}

export const requiredFiles = [
  ['RELEASE_COMMIT', `${'a'.repeat(40)}\n`],
  ['server/package.json', '{"name":"test-server"}\n'],
  ['server/package-lock.json', '{}\n'],
  ['server/prisma.config.ts', 'export default {};\n'],
  ['server/scripts/', '', '5'],
  ['server/scripts/guard-prisma-schema-mutation.js', 'export {};\n'],
  ['server/deploy/check-prisma-migrations.mjs', 'export {};\n'],
  ['server/deploy/database-identity.mjs', 'export {};\n'],
  ['server/deploy/migration-policy.mjs', 'export {};\n'],
  ['server/prisma/schema.prisma', 'datasource db { provider = "postgresql" url = env("DATABASE_URL") }\n'],
  ['server/prisma/migrations/migration_lock.toml', 'provider = "postgresql"\n'],
  ['server/prisma/migrations/20261027000000_free_service_warranty_followup_categories/migration.sql', 'SELECT 1;\n'],
  ['server/prisma/migrations/20261121000000_nullable_unlinked_assignment_history/migration.sql',
    'ALTER TABLE "cre_assignment_history" ALTER COLUMN "vehicleId" DROP NOT NULL;\n'],
  ['server/prisma/migrations/20261205000000_customer_navigation_sequences/migration.sql', 'SELECT 1;\n'],
  ['server/prisma/migrations/20261206000000_auth_sessions/migration.sql', 'SELECT 1;\n'],
  ['server/prisma/migrations/20261207000000_customer_navigation_followup_lists/migration.sql', 'SELECT 1;\n'],
  ['server/prisma/migrations/20261207010000_already_serviced_outcome/migration.sql', 'SELECT 1;\n'],
  ['server/prisma/migrations/20261207020000_vehicle_deactivation/migration.sql', 'SELECT 1;\n'],
  ['server/prisma/migrations/20261208000000_deactivation_scrapped_reason/migration.sql', "ALTER TYPE \"DeactivationReason\" ADD VALUE 'CAR_SCRAPPED';\n"],
  ['server/prisma/migrations/20261208010000_profile_call_origin/migration.sql', 'SELECT 1;\n'],
  ['server/prisma/migrations/20261213000000_ownership_transfer_and_fleet_lifecycle/migration.sql', 'SELECT 1;\n'],
  ['server/prisma/migrations/20261213010000_ro_import_ownership_pending_queue/migration.sql', 'SELECT 1;\n'],
  ['server/prisma/migrations/20261216000000_per_gm_vehicle_lifecycle/migration.sql', 'SELECT 1;\n'],
  ['server/prisma/migrations/20261217000000_organizational_hierarchy/migration.sql', 'SELECT 1;\n'],
  ['server/prisma/migrations/20261217120000_org_lifecycle_deletion_reassignment/migration.sql', 'SELECT 1;\n'],
  ['server/prisma/migrations/20261217130000_org_lifecycle_audit_remediation/migration.sql', 'SELECT 1;\n'],
  ['server/prisma/migrations/20261217140000_workshop_import_system/migration.sql', 'SELECT 1;\n'],
  ['server/src/server.js', 'console.log("test server");\n'],
  ['client/index.html', '<html><body><script type="module" src="/src/main.jsx"></script></body></html>\n'],
  ['client/package.json', '{"name":"test-client"}\n'],
  ['client/package-lock.json', '{}\n'],
  ['client/vite.config.js', 'export default {};\n'],
  ['client/src/main.jsx', ''],
];

export function makeArchive(entries) {
  const blocks = entries.map(([name, body, type, link]) => tarEntry(name, body, type, link));
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}
