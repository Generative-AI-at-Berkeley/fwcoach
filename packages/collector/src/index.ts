// Public surface for other workspace packages (the e2e suite and testkit).
export type {
  CollectContext,
  CollectResult,
  Cursor,
  DetectResult,
  DriftCounts,
  HarnessAdapter,
  Observation,
} from './adapters/types.js';
export { ClaudeCodeAdapter, type ClaudeCodeOptions } from './adapters/claude-code/index.js';
export { CursorAdapter, type CursorOptions } from './adapters/cursor/index.js';
export { CursorAgentAdapter, type CursorAgentOptions } from './adapters/cursor-agent/index.js';
export { KiroAdapter, type KiroOptions } from './adapters/kiro/index.js';
export { defaultAdapters } from './adapters/registry.js';
export type { EventBuffer, BufferStats } from './buffer/types.js';
export { DiskBuffer } from './buffer/disk-buffer.js';
export { MemoryBuffer } from './buffer/memory-buffer.js';
export { FileCursorStore } from './cursors.js';
export type { CredentialProvider, DeviceCredential } from './auth/credential-provider.js';
export { devCredentials, StaticCredentialProvider } from './auth/credential-provider.js';
export {
  JamfCredentialProvider,
  RegistrationCooldownError,
} from './auth/jamf-credential-provider.js';
export { CollectorConfig, loadConfig } from './config.js';
export { createLogger, type Logger } from './logger.js';
export { collectOnce, flushOnce, runDaemon, type CollectStats, type DaemonDeps } from './daemon.js';
export { dryRun } from './dry-run.js';
export { formatMessages, recordSent, SentLog } from './sent-log.js';
export { normalize, NormalizeError, type NormalizeContext } from './normalize/normalizer.js';
export { applyPolicy, ContentLevel, type KnownCatalog } from './policy/content-level.js';
export { KnownCatalogFile, loadKnownCatalog } from './policy/known-catalog.js';
export type { CatalogEntry, CatalogProvider } from './skills/catalog.js';
export {
  CatalogHostError,
  DirectorySource,
  HttpSource,
  MarketplaceCatalog,
  updatesAvailable,
} from './skills/catalog.js';
export type { InstalledSkill, SkillScanner } from './skills/inventory.js';
export { defaultScanners, scanAll } from './skills/scanners.js';
export { InventoryAdapter } from './skills/snapshot.js';
export { skillsCommand } from './skills/command.js';
export type { Uploader, UploadOutcome } from './upload/uploader.js';
export { HttpUploader } from './upload/uploader.js';
