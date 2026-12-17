import { createHash } from 'node:crypto';
import {
  createReadStream,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  writeSync,
  readdirSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';
import { finished } from 'node:stream/promises';

const blockSize = 512;
const maxCompressedBytes = 256 * 1024 * 1024;
const maxExpandedBytes = 1024 * 1024 * 1024;
const maxEntries = 100_000;
const decoder = new TextDecoder('utf-8', { fatal: true });
const allowedMigrationDirectories = [
  '20261027000000_free_service_warranty_followup_categories',
  '20261028000000_cre_service_category_permissions',
  '20261029000000_free_service_cre_role',
  '20261030_import_rollback_tracking',
  '20261031000000_import_batch_ccm_history',
  '20261101000000_add_immutable_workflow_ccm_ownership',
  '20261101150000_add_customer_contact_address',
  '20261102000000_ccm_scoped_repair_order_identity',
  '20261103000000_milestone_workshop_visit_reference',
  '20261104000000_cre_assignment_history',
  '20261105000000_shared_physical_vehicle_service_history',
  '20261106000000_remove_global_vehicle_unique_indexes',
  '20261107000000_scope_milestones_to_physical_vehicle',
  '20261108000000_align_shared_vehicle_schema',
  '20261109000000_unified_monthly_import_provenance',
  '20261110000000_permanent_cre_deletion',
  '20261111000000_manual_cre_redistribution',
  '20261112000000_physical_vehicle_last_service_date',
  '20261113000000_performance_aggregates',
  '20261114000000_service_contact_status',
  '20261115000000_snapshot_publication_fencing',
  '20261116000000_free_service_sequence_invalidation',
  '20261117000000_free_service_expiry_invalidation',
  '20261118000000_audit_log_created_at_index',
  '20261121000000_nullable_unlinked_assignment_history',
  '20261205000000_customer_navigation_sequences',
  '20261206000000_auth_sessions',
  '20261207000000_customer_navigation_followup_lists',
  '20261207010000_already_serviced_outcome',
  '20261207020000_vehicle_deactivation',
  '20261208000000_deactivation_scrapped_reason',
  '20261208010000_profile_call_origin',
  '20261213000000_ownership_transfer_and_fleet_lifecycle',
  '20261213010000_ro_import_ownership_pending_queue',
  '20261216000000_per_gm_vehicle_lifecycle',
  '20261217000000_organizational_hierarchy',
  '20261217120000_org_lifecycle_deletion_reassignment',
  '20261217130000_org_lifecycle_audit_remediation',
  '20261217140000_workshop_import_system',
];
const nullableHistoryMigration = '20261121000000_nullable_unlinked_assignment_history';
const navigationMigration = '20261205000000_customer_navigation_sequences';
const authSessionsMigration = '20261206000000_auth_sessions';
const navigationFollowUpMigration = '20261207000000_customer_navigation_followup_lists';
const alreadyServicedMigration = '20261207010000_already_serviced_outcome';
const vehicleDeactivationMigration = '20261207020000_vehicle_deactivation';
const deactivationScrappedReasonMigration = '20261208000000_deactivation_scrapped_reason';
const profileCallOriginMigration = '20261208010000_profile_call_origin';
const ownershipTransferMigration = '20261213000000_ownership_transfer_and_fleet_lifecycle';
const roImportPendingQueueMigration = '20261213010000_ro_import_ownership_pending_queue';
const perGmVehicleLifecycleMigration = '20261216000000_per_gm_vehicle_lifecycle';
const organizationalHierarchyMigration = '20261217000000_organizational_hierarchy';
const orgLifecycleDeletionReassignmentMigration = '20261217120000_org_lifecycle_deletion_reassignment';
const orgLifecycleAuditRemediationMigration = '20261217130000_org_lifecycle_audit_remediation';
const workshopImportSystemMigration = '20261217140000_workshop_import_system';

function fail(message) {
  throw new Error(message);
}

function readString(field) {
  const end = field.indexOf(0);
  if (end < 0) return decoder.decode(field);
  if (field.subarray(end + 1).some((byte) => byte !== 0)) {
    fail('Tar path field contains data after its null terminator.');
  }
  return decoder.decode(field.subarray(0, end));
}

function readOctal(field, label) {
  if ((field[0] & 0x80) !== 0) fail(`Base-256 tar ${label} values are not accepted.`);
  const value = field.toString('ascii').replace(/\0.*$/s, '').trim();
  if (!value) return 0;
  if (!/^[0-7]+$/.test(value)) fail(`Malformed tar ${label}.`);
  const number = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(number)) fail(`Tar ${label} is outside the supported range.`);
  return number;
}

class TarReader {
  constructor(stream) {
    this.iterator = stream[Symbol.asyncIterator]();
    this.buffer = Buffer.alloc(0);
  }

  async read(length) {
    while (this.buffer.length < length) {
      const { value, done } = await this.iterator.next();
      if (done) fail('Truncated tar archive.');
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, value]) : value;
    }
    const result = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return result;
  }

  async drainAndRequireZeros() {
    if (this.buffer.some((byte) => byte !== 0)) fail('Non-zero data follows the tar end marker.');
    for await (const chunk of { [Symbol.asyncIterator]: () => this.iterator }) {
      if (chunk.some((byte) => byte !== 0)) fail('Non-zero data follows the tar end marker.');
    }
  }
}

function canonicalMember(header) {
  const name = readString(header.subarray(0, 100));
  const prefix = readString(header.subarray(345, 500));
  const raw = prefix ? `${prefix}/${name}` : name;
  if (raw === './' || raw === '.') return '';
  if (!raw || raw.startsWith('/') || raw.includes('\\') || raw.includes('\0')) {
    fail('Absolute, empty, or malformed tar paths are not accepted.');
  }
  const normalized = raw.startsWith('./') ? raw.slice(2) : raw;
  const withoutTrailingSlash = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
  const parts = withoutTrailingSlash.split('/');
  if (
    !withoutTrailingSlash ||
    parts.some((part) => !part || part === '.' || part === '..' || part.includes(':')) ||
    /[\x00-\x1f\x7f]/.test(withoutTrailingSlash)
  ) {
    fail('Malformed or traversing tar path.');
  }
  return withoutTrailingSlash;
}

function containsForbiddenPath(name) {
  return name.split('/').some((part) => {
    const lower = part.toLowerCase();
    return lower.startsWith('.env') ||
      ['.git', 'backup', 'backups', 'coverage', 'node_modules', 'secrets', 'tests'].includes(lower) ||
      /(^|[._-])backup([._-]|$)/.test(lower) ||
      /\.(bak|old|orig|save|swp|tmp)$/.test(lower);
  });
}

function allowedMember(name, kind) {
  if (name && containsForbiddenPath(name)) return false;
  const migrationRoot = 'server/prisma/migrations';
  if (name === migrationRoot) return kind === 'directory';
  if (name === `${migrationRoot}/migration_lock.toml`) return kind === 'file';
  if (name.startsWith(`${migrationRoot}/`)) {
    const [migration, ...remaining] = name.slice(migrationRoot.length + 1).split('/');
    if (!allowedMigrationDirectories.includes(migration)) return false;
    if (!remaining.length) return kind === 'directory';
    if (remaining.length !== 1 || kind !== 'file') return false;
    if ([nullableHistoryMigration, navigationMigration, authSessionsMigration, navigationFollowUpMigration, alreadyServicedMigration, vehicleDeactivationMigration, deactivationScrappedReasonMigration, profileCallOriginMigration, ownershipTransferMigration, roImportPendingQueueMigration, perGmVehicleLifecycleMigration, organizationalHierarchyMigration, orgLifecycleDeletionReassignmentMigration, orgLifecycleAuditRemediationMigration, workshopImportSystemMigration].includes(migration)) return remaining[0] === 'migration.sql';
    return ['migration.sql', 'rollback.sql'].includes(remaining[0]);
  }
  if (name === '') return kind === 'directory';
  if (name === 'server' || name === 'client') return kind === 'directory';
  if (name === 'RELEASE_COMMIT' || name === 'RELEASE_MIGRATION_SHA256') return kind === 'file';
  if (name === 'server/src' || name === 'client/src' || name === 'client/public') return kind === 'directory';
  if (name.startsWith('client/src/') || name.startsWith('client/public/')) {
    return kind === 'file' || kind === 'directory';
  }
  if (name === 'client/index.html' || name === 'client/package.json' ||
      name === 'client/package-lock.json' || name === 'client/vite.config.js') return kind === 'file';
  if (name.startsWith('server/src/')) return kind === 'file' || kind === 'directory';
  if (name === 'server/package.json' || name === 'server/package-lock.json' ||
      name === 'server/prisma.config.ts' ||
      name === 'server/scripts/guard-prisma-schema-mutation.js' ||
      name === 'server/deploy/check-prisma-migrations.mjs' ||
      name === 'server/deploy/database-identity.mjs' ||
      name === 'server/deploy/migration-policy.mjs' ||
      name === 'server/prisma/schema.prisma') return kind === 'file';
  if (name === 'server/deploy' || name === 'server/prisma' || name === 'server/scripts') return kind === 'directory';
  return false;
}

function validateHeader(header, names) {
  const expectedChecksum = readOctal(header.subarray(148, 156), 'checksum');
  let actualChecksum = 0;
  for (let index = 0; index < blockSize; index += 1) {
    actualChecksum += index >= 148 && index < 156 ? 32 : header[index];
  }
  if (actualChecksum !== expectedChecksum) fail('Tar header checksum mismatch.');

  const magic = header.subarray(257, 263).toString('ascii');
  if (magic !== 'ustar\0') fail('Only POSIX ustar archives are accepted.');
  const type = header[156];
  const kind = type === 0 || type === 48 ? 'file' : type === 53 ? 'directory' : null;
  if (!kind) fail('Tar links, devices, extensions, and special files are not accepted.');
  const name = canonicalMember(header);
  const size = readOctal(header.subarray(124, 136), 'size');
  if ((kind === 'directory' && size !== 0) || (kind === 'file' && name.endsWith('/'))) {
    fail('Invalid tar entry type or size.');
  }
  if (!allowedMember(name, kind)) fail(`Unexpected release archive member: ${name || '.'}.`);
  if (names.has(name)) fail(`Duplicate release archive member: ${name || '.'}.`);
  for (const [existing, existingKind] of names) {
    if (existing && name.startsWith(`${existing}/`) && existingKind !== 'directory') {
      fail(`Tar path descends from a non-directory member: ${existing}.`);
    }
    if (name && existing.startsWith(`${name}/`) && kind !== 'directory') {
      fail(`Tar member would replace a required parent directory: ${name}.`);
    }
  }
  names.set(name, kind);
  return { name, kind, size };
}

function ensureDirectory(stage, relative) {
  let current = stage;
  if (lstatSync(current).isSymbolicLink()) fail('Staging directory cannot be a symbolic link.');
  for (const part of relative.split('/').filter(Boolean)) {
    current = path.join(current, part);
    try {
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail('Extraction parent is not a real directory.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      mkdirSync(current, { mode: 0o750 });
    }
  }
}

function safeFilePath(stage, member) {
  const resolved = path.resolve(stage, ...member.split('/'));
  if (!resolved.startsWith(`${path.resolve(stage)}${path.sep}`)) fail('Tar member escapes staging directory.');
  return resolved;
}

async function parseArchive(archive, stage) {
  const input = createReadStream(archive);
  const digest = createHash('sha256');
  let compressedBytes = 0;
  input.on('data', (chunk) => {
    compressedBytes += chunk.length;
    if (compressedBytes > maxCompressedBytes) input.destroy(new Error('Release archive exceeds size limit.'));
    digest.update(chunk);
  });
  const gunzip = createGunzip();
  input.pipe(gunzip);
  const reader = new TarReader(gunzip);
  const names = new Map();
  let expandedBytes = 0;
  let entryCount = 0;
  let zeroBlocks = 0;

  try {
    while (true) {
      const header = await reader.read(blockSize);
      if (header.every((byte) => byte === 0)) {
        zeroBlocks += 1;
        if (zeroBlocks === 2) {
          await reader.drainAndRequireZeros();
          break;
        }
        continue;
      }
      if (zeroBlocks) fail('Tar archive has a single end marker before another entry.');
      entryCount += 1;
      if (entryCount > maxEntries) fail('Release archive has too many members.');
      const member = validateHeader(header, names);
      expandedBytes += member.size;
      if (expandedBytes > maxExpandedBytes) fail('Expanded release archive exceeds size limit.');
      if (member.kind === 'directory' && stage) {
        const directory = member.name ? safeFilePath(stage, member.name) : stage;
        ensureDirectory(stage, member.name);
        if (directory !== stage) {
          const stat = lstatSync(directory);
          if (!stat.isDirectory() || stat.isSymbolicLink()) fail('Tar directory is not a real directory.');
        }
      }

      let output = null;
      if (stage && member.kind === 'file') {
        const parent = path.posix.dirname(member.name);
        ensureDirectory(stage, parent === '.' ? '' : parent);
        const filePath = safeFilePath(stage, member.name);
        const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL |
          (constants.O_NOFOLLOW || 0);
        const fd = openSync(filePath, flags, 0o640);
        output = { fd, remaining: member.size };
      }
      let remaining = member.size;
      while (remaining > 0) {
        const chunk = await reader.read(Math.min(remaining, 64 * 1024));
        if (output) {
          let offset = 0;
          while (offset < chunk.length) offset += writeSync(output.fd, chunk, offset);
        }
        remaining -= chunk.length;
      }
      if (output) closeSync(output.fd);
      const padding = (blockSize - (member.size % blockSize)) % blockSize;
      if (padding) await reader.read(padding);
    }
  } finally {
    input.destroy();
    gunzip.destroy();
    await finished(input).catch(() => {});
  }
  return { digest: digest.digest('hex'), names };
}

export async function extractReleaseArchive(archive, stage) {
  const initialStat = lstatSync(archive);
  if (!initialStat.isFile() || initialStat.isSymbolicLink() || initialStat.size > maxCompressedBytes) {
    fail('Release archive must be a regular file within the configured size limit.');
  }
  const validation = await parseArchive(archive, null);
  for (const required of [
    'RELEASE_COMMIT',
    'server/src/server.js',
    'server/package.json',
    'server/package-lock.json',
    'server/prisma.config.ts',
    'server/scripts/guard-prisma-schema-mutation.js',
    'server/deploy/check-prisma-migrations.mjs',
    'server/deploy/database-identity.mjs',
    'server/deploy/migration-policy.mjs',
    'server/prisma/schema.prisma',
    'server/prisma/migrations/migration_lock.toml',
    `server/prisma/migrations/${nullableHistoryMigration}/migration.sql`,
    `server/prisma/migrations/${navigationMigration}/migration.sql`,
    `server/prisma/migrations/${authSessionsMigration}/migration.sql`,
    `server/prisma/migrations/${navigationFollowUpMigration}/migration.sql`,
    `server/prisma/migrations/${alreadyServicedMigration}/migration.sql`,
    `server/prisma/migrations/${vehicleDeactivationMigration}/migration.sql`,
    `server/prisma/migrations/${deactivationScrappedReasonMigration}/migration.sql`,
    `server/prisma/migrations/${profileCallOriginMigration}/migration.sql`,
    `server/prisma/migrations/${ownershipTransferMigration}/migration.sql`,
    `server/prisma/migrations/${roImportPendingQueueMigration}/migration.sql`,
    `server/prisma/migrations/${perGmVehicleLifecycleMigration}/migration.sql`,
    `server/prisma/migrations/${organizationalHierarchyMigration}/migration.sql`,
    `server/prisma/migrations/${orgLifecycleDeletionReassignmentMigration}/migration.sql`,
    `server/prisma/migrations/${orgLifecycleAuditRemediationMigration}/migration.sql`,
    `server/prisma/migrations/${workshopImportSystemMigration}/migration.sql`,
    'client/index.html',
    'client/package.json',
    'client/package-lock.json',
    'client/vite.config.js',
    'client/src/main.jsx',
  ]) {
    if (!validation.names.has(required)) fail(`Required release archive member is missing: ${required}.`);
  }
  if (![...validation.names.keys()].some((name) =>
    /^server\/prisma\/migrations\/[^/]+\/migration\.sql$/.test(name))) {
    fail('Release archive contains no Prisma migration SQL files.');
  }
  const currentStat = lstatSync(archive);
  if (!currentStat.isFile() || currentStat.ino !== initialStat.ino ||
      currentStat.size !== initialStat.size || currentStat.mtimeMs !== initialStat.mtimeMs) {
    fail('Release archive changed during validation.');
  }
  const stageStat = lstatSync(stage);
  if (!stageStat.isDirectory() || stageStat.isSymbolicLink()) fail('Staging path must be a new real directory.');
  if (readdirSync(stage).length !== 0) fail('Staging directory must be empty before extraction.');
  const extracted = await parseArchive(archive, stage);
  if (extracted.digest !== validation.digest) fail('Release archive changed between validation and extraction.');
  if (extracted.names.has('RELEASE_MIGRATION_SHA256')) {
    const manifestLines = readFileSync(path.join(stage, 'RELEASE_MIGRATION_SHA256'), 'utf8')
      .split(/\r?\n/)
      .filter(Boolean);
    const expected = new Map();
    for (const line of manifestLines) {
      const match = line.match(/^([0-9a-f]{64})  (server\/prisma\/migrations\/[^/]+\/migration\.sql)$/);
      if (!match) fail('Malformed RELEASE_MIGRATION_SHA256 manifest entry.');
      expected.set(match[2], match[1]);
    }
    for (const reqMig of [
      ownershipTransferMigration,
      roImportPendingQueueMigration,
      perGmVehicleLifecycleMigration,
      organizationalHierarchyMigration,
      orgLifecycleDeletionReassignmentMigration,
      orgLifecycleAuditRemediationMigration,
      workshopImportSystemMigration,
    ]) {
      const rel = `server/prisma/migrations/${reqMig}/migration.sql`;
      if (!expected.has(rel)) fail(`RELEASE_MIGRATION_SHA256 is missing required migration: ${rel}.`);
    }
    for (const [rel, expectedHash] of expected) {
      const actualHash = createHash('sha256').update(readFileSync(path.join(stage, rel))).digest('hex');
      if (actualHash !== expectedHash) fail(`Migration checksum mismatch for ${rel}.`);
    }
  }
  return extracted;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, archive, stage] = process.argv.slice(2);
  if (command !== 'extract' || !archive || !stage) {
    console.error('Usage: safe-release-archive.mjs extract <archive> <empty-stage-directory>');
    process.exitCode = 2;
  } else {
    try {
      await extractReleaseArchive(archive, stage);
    } catch (error) {
      console.error(`Release archive rejected: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
