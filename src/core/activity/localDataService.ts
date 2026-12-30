import { intervals, insertInterval, insertMarket } from "../session/predictMarkets.js";
import { PredictStrategy, insertDecision } from "../session/predictStrategy.js";
import { SqlitePredictPreparations, storedPreparation } from "../session/sqlitePredictPreparations.js";
import { DEFAULT_WALLET_CHAINS } from "../session/chainAccounts.js";
import type { ExecutionOrigin } from "../session/transactionRequest.js";
import { SETTINGS_DOWNLOAD_FILE_SQL, SETTINGS_FILE_CLEANUP_SQL } from "../session/settingsFileIdentity.js";
import { hasUnsettledWalletWork } from "../session/sqliteWalletWorkflowStore.js";
import type Database from "better-sqlite3";
import type { AdapterLifecycleValidator } from "../action/adapterLifecycleValidation.js";
import { SuiEndpointError, parseGraphqlUrl, parseGrpcUrl } from "../suiEndpoint.js";
import {
  LOCAL_DATA_EXPORT_FORMAT,
  LOCAL_DATA_NETWORK,
  LocalDataError,
  type AccountExportRow,
  type ExternalActivityScanExportRow,
  type ExternalActivityObservationExportRow,
  type ExternalActivityTransactionExportRow,
  type LocalDataCounts,
  type StoredSettingsValues,
  type LocalDataEnvelope,
  type LocalDataImportPreview,
  type LocalDataMutationResult,
  type LocalDataPayload,
  type LocalDataService,
  type LocalSettingExportRow,
  type ReviewExecutionExportRow,
  type ReviewRequestExportRow,
  type ReviewSessionExportRow,
  type ReviewStateSnapshotExportRow,
  type ReviewStatusTransitionExportRow,
  type SqliteLocalDataServiceOptions
} from "./localDataTypes.js";
import {
  countsForPayload,
  invalidBackup,
  maxNumber,
  validateBackupBytes,
  projectLocalDataExport,
  suiGraphqlUrlFromPayload,
  suiGrpcUrlFromPayload
} from "./localDataValidation.js";

export * from "./localDataTypes.js";

type SqliteDatabase = Database.Database;
type CountRow = { count: number };

function storedSettings(rows: LocalSettingExportRow[]): StoredSettingsValues {
  const values = new Map(rows.map((row) => [row.key, JSON.parse(row.value_json)]));
  return { suiGrpcUrl: values.get("suiGrpcUrl") ?? null, suiGraphqlUrl: values.get("suiGraphqlUrl") ?? null,
    walletConnectionChains: values.get("walletConnectionChains") ?? null };
}

export class SqliteLocalDataService implements LocalDataService {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly options: SqliteLocalDataServiceOptions,
    private readonly validateAdapterLifecycle: AdapterLifecycleValidator
  ) {}

  private now(): Date { return this.options.now?.() ?? new Date(); }

  async getDataCounts(): Promise<LocalDataCounts> {
    return this.currentDataCountsSync();
  }

  advanceRequestDeadlines(now: Date): void { this.options.advanceRequestDeadlines(now); }

  private countsCache: { key: string; counts: LocalDataCounts } | undefined;
  currentDataCountsSync(now = this.now()): LocalDataCounts {
    return this.readWithCounts(() => { this.options.advanceRequestDeadlines(now); return {}; }).counts;
  }

  readWithCounts<T extends object>(read: () => T): T & { counts: LocalDataCounts } {
    const nested = this.db.inTransaction;
    const { facts, observed } = this.db.transaction(() => {
      const facts = read();
      const control = this.db.prepare("SELECT data_epoch, user_data_revision FROM settings_control WHERE id=1").get() as {
        data_epoch: number; user_data_revision: number };
      const key = `${control.data_epoch}:${control.user_data_revision}`;
      const observed = this.countsCache?.key === key ? this.countsCache : { key, counts: this.getDataCountsSync() };
      return { facts, observed };
    }).immediate();
    if (!nested) this.countsCache = observed;
    return { ...facts, counts: { ...observed.counts } };
  }

  async exportLocalData(now = new Date()): Promise<LocalDataEnvelope> { return this.exportLocalDataSync(now); }

  exportLocalDataSync(now = this.now()): LocalDataEnvelope {
    return this.db.transaction(() => {
      const envelope: LocalDataEnvelope = {
        format: LOCAL_DATA_EXPORT_FORMAT,
        network: LOCAL_DATA_NETWORK,
        exportedAt: now.toISOString(),
        data: {
          predictDecisions: new PredictStrategy(this.db).export(now),
          predictIntervals: intervals(this.db),
          predictMarkets: (this.db.prepare("SELECT origin,data FROM predict_markets ORDER BY origin,expiresAt").all() as { origin:string; data:string }[])
            .map(({origin,data}) => ({origin,data:JSON.parse(data)})),
          predictPreparations: this.db.prepare("SELECT * FROM predict_preparations ORDER BY preparationId,revision DESC")
            .all().map(storedPreparation).map(({imported:_,...p}) => p),
          accounts: this.selectAll<AccountExportRow>("accounts"),
          reviewSessions: this.selectAll<ReviewSessionExportRow>("review_sessions"),
          reviewStateSnapshots: this.selectAll<ReviewStateSnapshotExportRow>("review_state_snapshots"),
          reviewStatusTransitions: this.selectAll<ReviewStatusTransitionExportRow>("review_status_transitions"),
          // The origin is this installation's own fact and never leaves in a file.
          reviewExecutions: this.selectAll<ReviewExecutionExportRow & { origin: ExecutionOrigin }>("review_executions")
            .map(({ origin: _origin, ...row }) => row),
          reviewRequests: this.selectAll<ReviewRequestExportRow>("review_requests"),
          externalActivityScans: this.selectAll<ExternalActivityScanExportRow>("external_activity_scans"),
          externalActivityObservations: this.selectAll<ExternalActivityObservationExportRow>("external_activity_observations"),
          externalActivityTransactions: this.selectAll<ExternalActivityTransactionExportRow>("external_activity_transactions"),
          localSettings: this.selectAll<LocalSettingExportRow>("local_settings")
        }
      };
      return projectLocalDataExport(envelope, this.validateAdapterLifecycle);
    })();
  }

  validateBackupBytes(bytes: Uint8Array): LocalDataEnvelope {
    return validateBackupBytes(bytes, this.validateAdapterLifecycle);
  }

  previewValidatedImport(envelope: LocalDataEnvelope, now: Date): LocalDataImportPreview {
    return this.db.transaction((): LocalDataImportPreview => {
      this.options.advanceRequestDeadlines(now);
      return {
        status: "valid",
        format: envelope.format,
        network: envelope.network,
        exportedAt: envelope.exportedAt,
        currentSettings: storedSettings(this.selectAll<LocalSettingExportRow>("local_settings")),
        incomingSettings: storedSettings(envelope.data.localSettings),
        currentCounts: this.getDataCountsSync(),
        incomingCounts: countsForPayload(envelope.data),
        willReplace: true,
        restartRequiredAfterImport: true,
      };
    }).immediate();
  }

  // The caller commits this primitive with the admitted Settings card/result.
  // It contains no async gap or post-commit reconstruction of its own authority.
  applyValidatedReplacement(envelope: LocalDataEnvelope | undefined, now: Date, preserveCardId?: string): LocalDataMutationResult {
    this.assertReplacementAllowed(now);
    this.resetLocalDataTables(preserveCardId);
    if (envelope) {
      const importedPreparation = this.db.prepare(`INSERT INTO predict_preparations
        (preparationId,account,wrapperId,accountId,principalRaw,allowanceRaw,retainedRaw,revision,status,updatedAt,imported,rules)
        VALUES (@preparationId,@account,@wrapperId,@accountId,@principalRaw,@allowanceRaw,@retainedRaw,@revision,@status,@updatedAt,1,@rules)`);
      for (const preparation of envelope.data.predictPreparations) importedPreparation.run({...preparation,
        rules:preparation.rules ? JSON.stringify(preparation.rules) : null});
      for (const d of envelope.data.predictDecisions) insertDecision(this.db,d);
      for (const i of envelope.data.predictIntervals) insertInterval(this.db,i);
      for (const m of envelope.data.predictMarkets) insertMarket(this.db,m);
      this.insertAccounts(envelope.data.accounts);
      this.insertReviewSessions(envelope.data.reviewSessions);
      this.insertReviewStateSnapshots(envelope.data.reviewStateSnapshots);
      this.insertReviewRequests(envelope.data.reviewRequests);
      this.insertReviewStatusTransitions(envelope.data.reviewStatusTransitions);
      this.insertReviewExecutions(envelope.data.reviewExecutions);
      const games = new SqlitePredictPreparations(this.db);
      for (const p of envelope.data.predictPreparations) if (p.revision === 1) games.initialize(p.preparationId);
      for (const request of envelope.data.reviewRequests) if (request.predict_order_json) games.restore(request.attempt_id);
      this.insertExternalActivityScans(envelope.data.externalActivityScans);
      this.insertExternalActivityTransactions(envelope.data.externalActivityTransactions);
      const insertObservation = this.db.prepare("INSERT INTO external_activity_observations(scan_id,account_id,digest,detail_status) VALUES(?,?,?,?)");
      for (const o of envelope.data.externalActivityObservations) insertObservation.run(o.scan_id, o.account_id, o.digest, o.detail_status);
      this.insertLocalSettings(envelope.data.localSettings);
      this.syncSqliteSequences(envelope.data);
    } else this.insertDefaultSuiGrpcUrl(now);
    this.db.prepare("UPDATE settings_control SET data_epoch=data_epoch+1 WHERE id=1").run();
    if (preserveCardId) this.db.prepare(`UPDATE settings_operations SET data_epoch=(SELECT data_epoch FROM settings_control WHERE id=1)
      WHERE card_id=?`).run(preserveCardId);
    return { status: envelope ? "imported" : "reset", dataCounts: this.getDataCountsSync(), sessionsInvalidated: true };
  }

  notifyDataReplaced(): void { this.options.onDataReplaced?.(); }

  private resetLocalDataTables(preserveCardId?: string): void {
    this.db.prepare(`UPDATE settings_files SET invalidated=1 WHERE role='upload' OR ${SETTINGS_DOWNLOAD_FILE_SQL}`).run();
    if (preserveCardId) {
      // Deleted cards cannot report or retry their cleanup. Transfer cleanup
      // responsibility while preserving file identities and public backup paths.
      // Uploads remain invalidated and never replace the selected input.
      const operation = this.db.prepare("SELECT operation_id FROM settings_operations WHERE card_id=?").get(preserveCardId) as { operation_id: string } | undefined;
      if (!operation) throw new LocalDataError("internal_error", "The replacement result identity is unavailable.");
      this.db.prepare(`UPDATE settings_files SET cleanup_operation_id=? WHERE cleanup!='complete'
        AND ${SETTINGS_FILE_CLEANUP_SQL}`).run(operation.operation_id);
      this.db.prepare("DELETE FROM live_read_cards WHERE id!=?").run(preserveCardId);
    }
    else this.db.prepare("DELETE FROM live_read_cards").run();
    this.db.prepare("DELETE FROM wallet_connection_operations WHERE sdk_pending=0 AND status!='running' AND card_id NOT IN (SELECT id FROM live_read_cards)").run();
    for (const table of [
      "live_execution_details",
      "live_request_authority",
      "live_transaction_materials",
      "live_private_review_artifacts",
      "live_review_sessions",
      "external_activity_observations",
      "external_activity_transactions",
      "external_activity_scans",
      "review_state_snapshots",
      "review_status_transitions",
      "review_executions",
      "review_requests",
      "review_sessions",
      "live_predict_bindings", "predict_decisions", "predict_intervals", "predict_markets",
      "predict_game_totals",
      "predict_preparations",
      "coin_metadata_cache",
      "accounts",
      "local_settings"
    ]) {
      this.db.prepare(`DELETE FROM ${table}`).run();
    }
    this.db.prepare("DELETE FROM sqlite_sequence WHERE name IN ('accounts', 'review_state_snapshots', 'review_status_transitions')").run();
  }

  private insertDefaultSuiGrpcUrl(now: Date): void {
    const statement = this.db.prepare(
      `INSERT INTO local_settings (key, value_json, updated_at)
       VALUES (?, ?, ?)`
    );
    statement.run("suiGrpcUrl", JSON.stringify(parseGrpcUrl(this.options.suiGrpcUrl)), now.toISOString());
    statement.run("suiGraphqlUrl", JSON.stringify(parseGraphqlUrl(this.options.suiGraphqlUrl)), now.toISOString());
    statement.run("walletConnectionChains", JSON.stringify(DEFAULT_WALLET_CHAINS), now.toISOString());
  }

  getDataCountsSync(): LocalDataCounts {
    return {
      predictDecisions:this.count("predict_decisions"), predictIntervals:this.count("predict_intervals"), predictMarkets:this.count("predict_markets"),
      predictPreparations: this.count("predict_preparations"),
      predictOrderAttempts: (this.db.prepare("SELECT COUNT(*) AS count FROM review_requests WHERE predict_order_json IS NOT NULL").get() as CountRow).count,
      accounts: this.count("accounts"),
      reviewSessions: this.count("review_sessions"),
      reviewStateSnapshots: this.count("review_state_snapshots"),
      reviewStatusTransitions: this.count("review_status_transitions"),
      reviewExecutions: this.count("review_executions"),
      reviewRequests: this.count("review_requests"),
      outcomeUnknownRequests: (this.db.prepare("SELECT COUNT(*) AS count FROM review_requests WHERE request_status='outcome_unknown'").get() as CountRow).count,
      externalActivityScans: this.count("external_activity_scans"),
      externalActivityObservations: this.count("external_activity_observations"),
      externalActivityTransactions: this.count("external_activity_transactions"),
      localSettings: this.count("local_settings")
    };
  }

  private count(table: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as CountRow).count;
  }

  private selectAll<T>(table: string): T[] {
    return this.db.prepare(`SELECT * FROM ${table} ORDER BY rowid ASC`).all() as T[];
  }

  private insertAccounts(rows: AccountExportRow[]): void {
    const statement = this.db.prepare(`INSERT INTO accounts (id,chain_id,address,first_seen_at,last_used_at,first_source,last_source)
      VALUES (?,?,?,?,?,?,?)`);
    for (const row of rows) statement.run(row.id,row.chain_id,row.address,row.first_seen_at,row.last_used_at,row.first_source,row.last_source);
  }

  private insertReviewSessions(rows: ReviewSessionExportRow[]): void {
    const statement = this.db.prepare(
      `INSERT INTO review_sessions
        (id, plan_id, action_kind, adapter_id, protocol, account_id, current_status, plan_json, intent_json, created_at, updated_at, current_attempt_id, opened_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const row of rows) {
      statement.run(
        row.id,
        row.plan_id,
        row.action_kind,
        row.adapter_id,
        row.protocol,
        row.account_id,
        row.current_status,
        row.plan_json,
        row.intent_json,
        row.created_at,
        row.updated_at, row.current_attempt_id, row.opened_at
      );
    }
  }

  private insertReviewStateSnapshots(rows: ReviewStateSnapshotExportRow[]): void {
    const statement = this.db.prepare(
      `INSERT INTO review_state_snapshots
        (id, review_session_id, plan_id, account_id, status, blocked_reason, refresh_reason, state_json, updated_at, recorded_at, review_revision)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const row of rows) {
      statement.run(
        row.id,
        row.review_session_id,
        row.plan_id,
        row.account_id,
        row.status,
        row.blocked_reason,
        row.refresh_reason,
        row.state_json,
        row.updated_at,
        row.recorded_at, row.review_revision
      );
    }
  }

  private insertReviewStatusTransitions(rows: ReviewStatusTransitionExportRow[]): void {
    const statement = this.db.prepare(
      `INSERT INTO review_status_transitions
        (id, review_session_id, event, from_status, to_status, account_id, reason, transitioned_at, domain, attempt_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const row of rows) {
      statement.run(
        row.id,
        row.review_session_id,
        row.event,
        row.from_status,
        row.to_status,
        row.account_id,
        row.reason,
        row.transitioned_at, row.domain, row.attempt_id
      );
    }
  }

  private insertReviewRequests(rows: ReviewRequestExportRow[]): void {
    const insert = this.db.prepare(`INSERT INTO review_requests
      (attempt_id,review_session_id,plan_id,review_revision,account_id,transaction_digest,review_state_json,request_status,
       revision,reason,created_at,updated_at,signature_verified_at,submission_admitted_at,predict_order_json,observation_json)
      VALUES (@attempt_id,@review_session_id,@plan_id,@review_revision,@account_id,@transaction_digest,@review_state_json,@request_status,
       @revision,@reason,@created_at,@updated_at,@signature_verified_at,@submission_admitted_at,@predict_order_json,@observation_json)`);
    for (const row of rows) insert.run(row);
  }

  private insertReviewExecutions(rows: ReviewExecutionExportRow[]): void {
    const statement = this.db.prepare(
      `INSERT INTO review_executions
        (review_session_id, plan_id, account_id, status, tx_digest, explorer_url, failure_reason, result_json, recorded_at, updated_at, attempt_id, origin)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'imported')`
    );
    for (const row of rows) {
      statement.run(
        row.review_session_id,
        row.plan_id,
        row.account_id,
        row.status,
        row.tx_digest,
        row.explorer_url,
        row.failure_reason,
        row.result_json,
        row.recorded_at,
        row.updated_at, row.attempt_id
      );
    }
  }

  private insertExternalActivityScans(rows: ExternalActivityScanExportRow[]): void {
    const statement = this.db.prepare(
      `INSERT INTO external_activity_scans
        (scan_id, kind, account_id, relationship, input_digest, continuity_json, source_upper_timestamp, source_upper_checkpoint, function_target, from_checkpoint, to_checkpoint,
         from_timestamp, to_timestamp, limit_count, request_cursor, response_cursor, predecessor_scan_id, endpoint_host, endpoint_sha256,
         chain_identifier, fetched_at, stored_count, skipped_count, outside_filter_count, unconfirmed_relation_count, has_more, window_complete,
         incomplete_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const row of rows) {
      statement.run(
        row.scan_id,
        row.kind,
        row.account_id,
        row.relationship,
        row.input_digest, row.continuity_json,
        row.source_upper_timestamp, row.source_upper_checkpoint,
        row.function_target,
        row.from_checkpoint,
        row.to_checkpoint,
        row.from_timestamp,
        row.to_timestamp,
        row.limit_count,
        row.request_cursor,
        row.response_cursor,
        row.predecessor_scan_id,
        row.endpoint_host, row.endpoint_sha256,
        row.chain_identifier,
        row.fetched_at,
        row.stored_count,
        row.skipped_count, row.outside_filter_count, row.unconfirmed_relation_count,
        row.has_more,
        row.window_complete,
        row.incomplete_reason
      );
    }
  }

  private insertExternalActivityTransactions(rows: ExternalActivityTransactionExportRow[]): void {
    const statement = this.db.prepare(
      `INSERT INTO external_activity_transactions
        (account_id, digest, relationship, checkpoint, timestamp, status, known_sender_account_id,
         first_scan_id, last_scan_id, first_fetched_at, last_fetched_at, detail_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const row of rows) {
      statement.run(
        row.account_id,
        row.digest,
        row.relationship,
        row.checkpoint,
        row.timestamp,
        row.status,
        row.known_sender_account_id,
        row.first_scan_id,
        row.last_scan_id,
        row.first_fetched_at,
        row.last_fetched_at,
        row.detail_json
      );
    }
  }

  private insertLocalSettings(rows: LocalSettingExportRow[]): void {
    const statement = this.db.prepare(
      `INSERT INTO local_settings (key, value_json, updated_at)
       VALUES (?, ?, ?)`
    );
    for (const row of rows) {
      statement.run(row.key, row.value_json, row.updated_at);
    }
  }

  private syncSqliteSequences(data: LocalDataPayload): void {
    const sequenceRows = [
      ["accounts", maxNumber(data.accounts.map((row) => row.id))],
      ["review_state_snapshots", maxNumber(data.reviewStateSnapshots.map((row) => row.id))],
      ["review_status_transitions", maxNumber(data.reviewStatusTransitions.map((row) => row.id))]
    ] as const;
    const update = this.db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = ?");
    const insert = this.db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)");
    for (const [name, seq] of sequenceRows) {
      if (seq > 0) {
        const result = update.run(seq, name);
        if (result.changes === 0) {
          insert.run(name, seq);
        }
      }
    }
  }

  // Preparation and final replacement use the same rule without starting wallet I/O.
  // Deadlines are applied first, so an ended approval wait does not block.
  assertReplacementAllowed(now = this.now()): void {
    this.options.advanceRequestDeadlines(now);
    this.assertReplacementEligible(now);
  }
  // The same rule as a read: it changes nothing. Eligibility shown to a reader
  // uses it after that reader has committed deadline transitions by itself, so
  // the offered confirmation and the impact it shows come from one state.
  assertReplacementEligible(now = this.now()): void {
    if (hasUnsettledWalletWork(this.db, now) || this.options.hasUnsavedWalletOutcome()) {
      throw new LocalDataError("input_invalid", "A wallet request is still unsettled.", { reason: "wallet_request_unsettled" });
    }
  }

  async verifyImportEndpoints(envelope: LocalDataEnvelope): Promise<LocalDataEnvelope> {
    await this.verifyImportedSuiGrpcUrl(suiGrpcUrlFromPayload(envelope.data));
    await this.verifyImportedSuiGraphqlUrl(suiGraphqlUrlFromPayload(envelope.data));
    return envelope;
  }

  private async verifyImportedSuiGrpcUrl(url: string): Promise<void> {
    try {
      await this.options.verifySuiGrpcUrl(url);
    } catch (error) {
      if (error instanceof SuiEndpointError) {
        throw invalidBackup("invalid_sui_grpc_url_endpoint", { endpointReason: error.kind });
      }
      throw new LocalDataError("internal_error", "Could not verify imported Sui gRPC endpoint", {
        message: "Could not verify imported Sui gRPC endpoint"
      });
    }
  }

  private async verifyImportedSuiGraphqlUrl(url: string): Promise<void> {
    try {
      await this.options.verifySuiGraphqlUrl(url);
    } catch (error) {
      if (error instanceof SuiEndpointError) {
        throw invalidBackup("invalid_sui_graphql_url_endpoint", { endpointReason: error.kind });
      }
      throw new LocalDataError("internal_error", "Could not verify imported Sui GraphQL endpoint", {
        message: "Could not verify imported Sui GraphQL endpoint"
      });
    }
  }
}
