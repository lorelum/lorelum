import { randomUUID } from "node:crypto";
import { noopEmitter, withDiagnosticLevel, type LogEmitter } from "@lorelum/log";

import {
  createContentAddressedSemanticServices,
  createVectorExecution,
  DEFAULT_VECTOR_RETRIEVAL_METHOD_ID,
  resolveVectorRetrievalMethod,
  indexCorpusDigest,
  InvalidProjectRootError,
  ContentAddressedSemanticProgressService,
  contentSemanticArtifactId,
  defaultQueryArtifactCacheRoot,
  resolveProjectContext,
  SemanticIndexError,
  SemanticIndexIncompatibleError,
  SemanticIndexNotReadyError,
  SemanticIndexQueryError,
  type ContentAddressedCorpus,
  type EmbeddingPort,
  type EncodingContract,
  type VectorExecution,
  type VectorRetrievalMethodId,
  type LocalStore,
  type QueryRequest,
  type SemanticQueryResult,
  type StorageRoot,
  StoreBusyError,
  StoreRecoveryRequiredError,
} from "@lorelum/engine";

import { waitForCompletionOrDeadline } from "../../lifecycle/deadline";
import { BackendError } from "../../protocol/errors";
import { resolveRequestedRetrievalMethod } from "../../protocol/retrieval-method";
import { EmbeddingError, embeddingErrorCodes } from "../embedding/errors";
import type { PreparationDiagnosticContext } from "../embedding/service";
import { HYBRID_ENCODING_ID as hybridEncodingId } from "../embedding/model";
import type { CancellableEmbeddingPort } from "../index/embedding-adapter";
import type { ModelPreparation, ModelStatus } from "../embedding/dto";
import type { IndexOperation, IndexOperationErrorCode, IndexStatus } from "../index/model";
import type { QueryRanking } from "./model";

const MAX_IN_MEMORY_OPERATIONS = 128;
const MAX_CACHED_STORE_SNAPSHOTS = 8;

export interface StoreTargetRequest {
  readonly kind: "store";
  readonly cacheRoot: string;
  readonly retrievalMethod?: VectorRetrievalMethodId;
}
export interface ProjectContextTargetRequest {
  readonly kind: "project";
  readonly cacheRoot: string;
  readonly retrievalMethod?: VectorRetrievalMethodId;
  /** CLI working directory used for Backend-side automatic layer discovery. */
  readonly startDirectory?: string;
  /** Explicit leaf supplied by --project-root, when present. */
  readonly projectRoot?: string;
}
export type ContentAddressedTargetRequest = StoreTargetRequest | ProjectContextTargetRequest;

export function resolveSemanticTargetRequest(input: {
  readonly retrievalMethod?: unknown;
  readonly projectContext?:
    | {
        readonly projectRoot?: string | undefined;
        readonly startDirectory?: string | undefined;
        readonly cacheRoot: string;
      }
    | undefined;
  readonly cacheRoot?: string | undefined;
}): ContentAddressedTargetRequest {
  const retrievalMethod = resolveRequestedRetrievalMethod(input.retrievalMethod);
  if (input.projectContext !== undefined) {
    return {
      kind: "project",
      retrievalMethod,
      cacheRoot: input.projectContext.cacheRoot,
      ...(input.projectContext.projectRoot === undefined
        ? {}
        : { projectRoot: input.projectContext.projectRoot }),
      ...(input.projectContext.startDirectory === undefined
        ? {}
        : { startDirectory: input.projectContext.startDirectory }),
    };
  }
  return {
    kind: "store",
    retrievalMethod,
    cacheRoot: input.cacheRoot ?? defaultQueryArtifactCacheRoot(),
  };
}

export interface QueryContextSummary {
  readonly state: "ready" | "degraded";
  readonly warnings: {
    readonly code: "config.invalid" | "pack.invalid" | "practice.invalid" | "source.unsafe";
    readonly layerDepth: number;
    readonly packName?: string;
    readonly practiceId?: string;
  }[];
}
export interface ContentAddressedSemanticIndexingResult {
  readonly state: "indexing";
  readonly operationId: string;
  readonly indexedPracticeCount: number;
  readonly totalPracticeCount: number;
  readonly context?: QueryContextSummary;
}
export interface ContentAddressedSemanticPreparingResult {
  readonly state: "preparing";
  readonly preparationId: string;
  readonly context?: QueryContextSummary;
}
export interface ContentAddressedSemanticPartialResult extends SemanticQueryResult {
  readonly ranking: "vector";
  readonly indexedPracticeCount: number;
  readonly totalPracticeCount: number;
  readonly operationId: string;
  readonly context?: QueryContextSummary;
}
export type ContentAddressedSemanticQueryResult =
  | (SemanticQueryResult & {
      readonly ranking: QueryRanking;
      readonly context?: QueryContextSummary;
    })
  | ContentAddressedSemanticPartialResult
  | ContentAddressedSemanticIndexingResult
  | ContentAddressedSemanticPreparingResult;

export interface ContentAddressedSemanticRuntimePort {
  query(
    root: StorageRoot,
    target: ContentAddressedTargetRequest,
    query: QueryRequest,
    policy: QueryPolicy,
    diagnosticContext?: PreparationDiagnosticContext,
  ): Promise<ContentAddressedSemanticQueryResult>;
  indexStatus(root: StorageRoot, target: ContentAddressedTargetRequest): Promise<IndexStatus>;
  build(
    root: StorageRoot,
    target: ContentAddressedTargetRequest,
    diagnosticContext?: PreparationDiagnosticContext,
  ): Promise<IndexOperation>;
  rebuild(
    root: StorageRoot,
    target: ContentAddressedTargetRequest,
    diagnosticContext?: PreparationDiagnosticContext,
  ): Promise<IndexOperation>;
  indexOperation(operationId: string): Promise<IndexOperation | undefined>;
  waitForIdle(deadline?: number): Promise<void>;
}
export interface ContentAddressedSemanticModelPreparation {
  /** Read-only state lets a successful explicit model load clear an old terminal failure. */
  status?(): Pick<ModelStatus, "state">;
  readonly npu?: {
    available(): boolean;
    prepare(): Promise<boolean>;
    embed: EmbeddingPort["embed"];
  };
  beginModelPreparation(): ModelPreparation;
  waitModelPreparation(preparationId: string): Promise<ModelStatus>;
}

interface QueryPolicy {
  readonly ranking: QueryRanking;
  readonly maxWaitMs: number;
  readonly minCoveragePercent: number;
  readonly signal?: AbortSignal | undefined;
}
interface SemanticTarget {
  readonly kind: "project" | "store";
  readonly sourceId: string;
  readonly targetSlotId: string;
  readonly cacheScopeId: string;
  /** A single queue entry per corpus and projection; storage uses execution.profile. */
  readonly queueArtifactId: string;
  readonly fallback?: VectorExecution;
  readonly corpus: ContentAddressedCorpus;
  readonly cacheRoot: string;
  readonly execution: VectorExecution;
  /** Store revision is only an opaque cache checkpoint, never an artifact key. */
  readonly sourceRevision?: number;
  readonly context?: QueryContextSummary;
  readonly isCurrent: () => Promise<boolean>;
}
interface SemanticOperation extends Pick<SemanticTarget, "corpus" | "cacheRoot"> {
  readonly operationId: string;
  readonly key: string;
  execution: VectorExecution;
  readonly task: Promise<void>;
  readonly attachPreparationDiagnostics: (context?: PreparationDiagnosticContext) => void;
}
interface OperationStateRecord {
  readonly operationId: string;
  readonly key: string;
  readonly targetSlotId: string;
  profileId: string;
  state: "queued" | "preparing" | "building" | "superseded" | "ready" | "failed";
  preparationId?: string;
  error?: IndexOperationErrorCode;
  indexedPracticeCount: number;
  totalPracticeCount: number;
}
interface CachedStoreSnapshot {
  readonly rootBinding: string;
  readonly effectiveRevision: number;
  readonly manifestDigest: string;
  readonly corpus: ContentAddressedCorpus;
}

/** Shared daemon-owned target queue for Store-only and ProjectContext corpora. */
export class ContentAddressedSemanticRuntime implements ContentAddressedSemanticRuntimePort {
  private readonly operations = new Map<string, SemanticOperation>();
  private readonly starting = new Map<string, Promise<SemanticOperation>>();
  private readonly desiredTargetBySlot = new Map<string, string>();
  private readonly recordsById = new Map<string, OperationStateRecord>();
  private readonly latestRecordByKey = new Map<string, OperationStateRecord>();
  private readonly storeSnapshotCache = new Map<string, CachedStoreSnapshot>();
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: Pick<
      LocalStore,
      "readEffectivePracticeSnapshot" | "readSnapshotIdentity"
    >,
    private readonly encoding: EncodingContract,
    private readonly documentEmbedding: EmbeddingPort,
    private readonly queryEmbedding: CancellableEmbeddingPort,
    private readonly modelPreparation: ContentAddressedSemanticModelPreparation,
    private readonly onIndexActivityChange?: (active: boolean) => Promise<void>,
    private readonly diagnostics: LogEmitter = noopEmitter,
  ) {}

  private static hash(parts: readonly string[]): string {
    const hasher = new Bun.CryptoHasher("sha256");
    for (const part of parts) {
      hasher.update(part);
      hasher.update("\0");
    }
    return hasher.digest("hex");
  }
  private cacheScopeId(cacheRoot: string): string {
    return ContentAddressedSemanticRuntime.hash(["semantic-cache-scope/v1", cacheRoot]);
  }
  private targetSlotId(
    kind: SemanticTarget["kind"],
    sourceId: string,
    cacheScopeId: string,
    execution: VectorExecution,
  ): string {
    return ContentAddressedSemanticRuntime.hash([
      "semantic-target-slot/v1",
      kind,
      sourceId,
      execution.profile.profileId,
      cacheScopeId,
    ]);
  }
  private operationKey(target: Pick<SemanticTarget, "cacheScopeId" | "queueArtifactId">): string {
    return `${target.cacheScopeId}:${target.queueArtifactId}`;
  }

  private saveRecord(record: OperationStateRecord): void {
    // Refresh insertion order for bounded LRU eviction.
    this.recordsById.delete(record.operationId);
    this.recordsById.set(record.operationId, record);
    this.latestRecordByKey.set(record.key, record);
    if (this.recordsById.size > MAX_IN_MEMORY_OPERATIONS) {
      for (const [id, candidate] of this.recordsById) {
        if (
          id === record.operationId ||
          isPending(candidate.state) ||
          this.operations.get(candidate.key)?.operationId === id
        ) {
          continue;
        }
        this.recordsById.delete(id);
        if (this.latestRecordByKey.get(candidate.key)?.operationId === id) {
          this.latestRecordByKey.delete(candidate.key);
        }
        if (this.recordsById.size <= MAX_IN_MEMORY_OPERATIONS) break;
      }
    }
  }

  private async projectTarget(
    root: StorageRoot,
    request: ProjectContextTargetRequest,
  ): Promise<SemanticTarget> {
    const snapshot = await resolveProjectContext({
      store: this.store,
      storageRoot: root,
      ...(request.startDirectory === undefined ? {} : { startDirectory: request.startDirectory }),
      ...(request.projectRoot === undefined ? {} : { projectRoot: request.projectRoot }),
    });
    if (snapshot === undefined) {
      if (request.projectRoot !== undefined) throw new InvalidProjectRootError();
      return this.storeTarget(root, {
        kind: "store",
        cacheRoot: request.cacheRoot,
        ...(request.retrievalMethod === undefined
          ? {}
          : { retrievalMethod: request.retrievalMethod }),
      });
    }
    const corpus: ContentAddressedCorpus = snapshot;
    const cacheScopeId = this.cacheScopeId(request.cacheRoot);
    const execution = this.executionFor(request);
    const targetSlotId = this.targetSlotId(
      "project",
      snapshot.projectRootId,
      cacheScopeId,
      execution,
    );
    const artifactId = contentSemanticArtifactId(corpus, execution.profile.profileId);
    return {
      kind: "project",
      sourceId: snapshot.projectRootId,
      targetSlotId,
      cacheScopeId,
      queueArtifactId: artifactId,
      corpus,
      cacheRoot: request.cacheRoot,
      execution,
      context: {
        state: snapshot.state,
        warnings: snapshot.warnings.map((warning) => ({
          code: warning.code,
          layerDepth: warning.layerDepth,
          ...(warning.packName === undefined ? {} : { packName: warning.packName }),
          ...(warning.practiceId === undefined ? {} : { practiceId: warning.practiceId }),
        })),
      },
      isCurrent: async () => {
        const current = await resolveProjectContext({
          store: this.store,
          storageRoot: root,
          ...(request.startDirectory === undefined
            ? {}
            : { startDirectory: request.startDirectory }),
          ...(request.projectRoot === undefined ? {} : { projectRoot: request.projectRoot }),
        });
        return (
          current !== undefined &&
          current.projectRootId === snapshot.projectRootId &&
          current.indexCorpusDigest === corpus.indexCorpusDigest
        );
      },
    };
  }

  private async storeTarget(
    root: StorageRoot,
    request: StoreTargetRequest,
  ): Promise<SemanticTarget> {
    const identity = await this.store.readSnapshotIdentity(root);
    let cached = this.storeSnapshotCache.get(root.rootPath);
    let snapshotIdentity = identity;
    if (
      cached === undefined ||
      cached.rootBinding !== identity.rootBinding ||
      cached.effectiveRevision !== identity.effectiveRevision ||
      cached.manifestDigest !== identity.manifestDigest
    ) {
      const snapshot = await this.store.readEffectivePracticeSnapshot(root);
      snapshotIdentity = snapshot.identity;
      cached = {
        rootBinding: snapshot.identity.rootBinding,
        effectiveRevision: snapshot.identity.effectiveRevision,
        manifestDigest: snapshot.identity.manifestDigest,
        corpus: {
          practices: snapshot.practices,
          indexCorpusDigest: indexCorpusDigest(snapshot.practices),
        },
      };
      this.storeSnapshotCache.delete(root.rootPath);
      this.storeSnapshotCache.set(root.rootPath, cached);
      if (this.storeSnapshotCache.size > MAX_CACHED_STORE_SNAPSHOTS) {
        const oldest = this.storeSnapshotCache.keys().next().value;
        if (oldest !== undefined) this.storeSnapshotCache.delete(oldest);
      }
    }
    const { corpus } = cached;
    const cacheScopeId = this.cacheScopeId(request.cacheRoot);
    const sourceId = ContentAddressedSemanticRuntime.hash([
      "semantic-store-source/v1",
      root.rootPath,
    ]);
    const execution = this.executionFor(request);
    const targetSlotId = this.targetSlotId("store", sourceId, cacheScopeId, execution);
    const artifactId = contentSemanticArtifactId(corpus, execution.profile.profileId);
    return {
      kind: "store",
      sourceId,
      targetSlotId,
      cacheScopeId,
      queueArtifactId: artifactId,
      corpus,
      cacheRoot: request.cacheRoot,
      execution,
      sourceRevision: snapshotIdentity.effectiveRevision,
      isCurrent: async () => {
        const current = await this.store.readSnapshotIdentity(root);
        return (
          current.rootBinding === snapshotIdentity.rootBinding &&
          current.effectiveRevision === snapshotIdentity.effectiveRevision &&
          current.manifestDigest === snapshotIdentity.manifestDigest
        );
      },
    };
  }

  private executionFor(request: ContentAddressedTargetRequest): VectorExecution {
    return createVectorExecution(
      this.encoding,
      resolveVectorRetrievalMethod(request.retrievalMethod ?? DEFAULT_VECTOR_RETRIEVAL_METHOD_ID),
    );
  }

  private async resolveTarget(
    root: StorageRoot,
    request: ContentAddressedTargetRequest,
    force = false,
  ): Promise<SemanticTarget> {
    const cpu = await (request.kind === "project"
      ? this.projectTarget(root, request)
      : this.storeTarget(root, request));
    const npu = this.modelPreparation.npu;
    if (!npu) return cpu;
    const key = this.operationKey(cpu);
    const live = this.operations.get(key) ?? (await this.starting.get(key));
    if (live) return { ...cpu, execution: live.execution };
    const available = npu.available();
    if (force && !available) return cpu;
    const hybrid = {
      ...cpu,
      execution: createVectorExecution(
        { ...this.encoding, encodingId: hybridEncodingId },
        cpu.execution.method,
      ),
    };
    // Probe the alternative first. The common cold CPU path and warm mixed path
    // don't need to open their own ready database before the actual query.
    const other = await this.progress(available ? cpu : hybrid).status();
    if (available) {
      if (other.state === "ready" || (other.state === "indexing" && other.indexedPracticeCount > 0))
        return cpu;
      return hybrid;
    }
    if (other.state === "ready")
      return (await this.progress(cpu).status()).state === "ready" ? cpu : hybrid;
    if (other.state !== "indexing" || !other.indexedPracticeCount) return cpu;
    const previous = this.latestRecordByKey.get(key);
    if (previous?.state === "failed" && previous.error === "embedding.npu-failed") return cpu;
    const current = await this.progress(cpu).status();
    if (current.state === "ready" || current.indexedPracticeCount > 0) return cpu;
    return { ...hybrid, fallback: cpu.execution };
  }

  private queryEmbeddingFor(execution: VectorExecution, signal?: AbortSignal): EmbeddingPort {
    const mixed = execution.profile.encodingId === hybridEncodingId;
    if (!mixed && !signal) return this.queryEmbedding;
    return {
      maxBatchSize: this.queryEmbedding.maxBatchSize,
      embed: async (inputs) => {
        const batch = await this.queryEmbedding.embed(inputs, signal ? { signal } : undefined);
        // Both profiles use CPU queries; validation expects the selected index identity.
        return mixed ? { encodingId: hybridEncodingId, vectors: batch.vectors } : batch;
      },
    };
  }

  private progress(
    target: Pick<SemanticTarget, "corpus" | "cacheRoot" | "execution">,
    queryEmbedding: EmbeddingPort = this.queryEmbedding,
  ): ContentAddressedSemanticProgressService {
    return new ContentAddressedSemanticProgressService(
      target.corpus,
      target.cacheRoot,
      target.execution,
      this.documentEmbedding,
      undefined,
      undefined,
      queryEmbedding,
    );
  }

  private async indexStatusForTarget(target: SemanticTarget): Promise<IndexStatus> {
    const status = await this.progress(target).status();
    const live = this.operations.get(this.operationKey(target));
    if ((status.state === "indexing" || status.state === "missing") && live !== undefined) {
      const record = this.recordsById.get(live.operationId);
      return {
        state: "indexing",
        profileId: target.execution.profile.profileId,
        operationId: live.operationId,
        indexedPracticeCount:
          status.state === "indexing"
            ? status.indexedPracticeCount
            : (record?.indexedPracticeCount ?? 0),
        totalPracticeCount:
          status.state === "indexing"
            ? status.totalPracticeCount
            : (record?.totalPracticeCount ?? target.corpus.practices.length),
      };
    }
    if (status.state === "missing") {
      return { state: "missing", profileId: target.execution.profile.profileId };
    }
    if (status.state === "indexing") {
      return { state: "stale", profileId: target.execution.profile.profileId };
    }
    return {
      state: status.state,
      profileId: target.execution.profile.profileId,
      ...(status.state === "ready" ? { vectorCount: status.indexedPracticeCount } : {}),
    };
  }

  private async start(
    target: SemanticTarget,
    force = false,
    diagnosticContext?: PreparationDiagnosticContext,
  ): Promise<SemanticOperation> {
    const key = this.operationKey(target);
    this.desiredTargetBySlot.set(target.targetSlotId, key);
    const live = this.operations.get(key);
    if (live !== undefined) {
      live.attachPreparationDiagnostics(diagnosticContext);
      return live;
    }
    const pending = this.starting.get(key);
    if (pending !== undefined) {
      const operation = await pending;
      operation.attachPreparationDiagnostics(diagnosticContext);
      return operation;
    }
    const work = this.startNew(target, force, key, diagnosticContext);
    this.starting.set(key, work);
    try {
      return await work;
    } finally {
      if (this.starting.get(key) === work) this.starting.delete(key);
    }
  }

  private async startNew(
    target: SemanticTarget,
    force: boolean,
    key: string,
    diagnosticContext?: PreparationDiagnosticContext,
  ): Promise<SemanticOperation> {
    const active = this.operations.get(key);
    if (active !== undefined) {
      active.attachPreparationDiagnostics(diagnosticContext);
      return active;
    }
    const operationId = randomUUID();
    let preparationId: string | undefined;
    const preparationObservers: PreparationDiagnosticContext[] = [];
    const recordPreparationAcceptance = (context: PreparationDiagnosticContext) => {
      withDiagnosticLevel(this.diagnostics, context.diagnosticLevel).emit({
        level: "info",
        component: "backend",
        event: "trace.preparation.accepted",
        traceId: context.traceId,
        requestId: context.requestId ?? randomUUID(),
        preparationId,
        operationId,
      });
    };
    // Joining callers must be linked before shared preparation can fail, including
    // when a normal request created the operation before a debug caller arrived.
    const attachPreparationDiagnostics = (context?: PreparationDiagnosticContext) => {
      if (context?.traceId === undefined) return;
      if (preparationId === undefined) preparationObservers.push(context);
      else recordPreparationAcceptance(context);
    };
    attachPreparationDiagnostics(diagnosticContext);

    for (const existing of this.recordsById.values()) {
      if (
        existing.targetSlotId === target.targetSlotId &&
        existing.operationId !== operationId &&
        isPending(existing.state)
      ) {
        existing.state = "superseded";
      }
    }

    await this.onIndexActivityChange?.(true);
    const record: OperationStateRecord = {
      operationId,
      key,
      targetSlotId: target.targetSlotId,
      profileId: target.execution.profile.profileId,
      state: "queued",
      indexedPracticeCount: 0,
      totalPracticeCount: target.corpus.practices.length,
    };
    this.saveRecord(record);

    this.diagnostics.emit({
      time: new Date().toISOString(),
      level: "info",
      component: "backend",
      event: "backend.operation.started",
      operationId,
      count: target.corpus.practices.length,
    });
    const desired = () => this.desiredTargetBySlot.get(target.targetSlotId) === key;
    const npu = this.modelPreparation.npu;
    const run = async (): Promise<"ready" | "superseded"> => {
      if (!desired()) return "superseded";
      let encoded = false;
      const build = async (): Promise<"ready" | "superseded"> => {
        const { execution } = operation;
        const mixed = execution.profile.encodingId === hybridEncodingId;
        const tracked = new ContentAddressedSemanticProgressService(
          target.corpus,
          target.cacheRoot,
          execution,
          {
            maxBatchSize: this.documentEmbedding.maxBatchSize,
            embed: (inputs) => {
              // Leave the writer before restoring a cold device, only on a cache miss.
              if (mixed && target.fallback && !encoded && !npu!.available())
                throw new EmbeddingError("embedding.not-loaded");
              encoded = true;
              return mixed ? npu!.embed(inputs) : this.documentEmbedding.embed(inputs);
            },
          },
          desired,
          async ({ indexedPracticeCount }) => {
            record.state = "building";
            record.indexedPracticeCount = indexedPracticeCount;
          },
          this.queryEmbedding,
          {
            sourceSlotId: target.targetSlotId,
            ...(target.sourceRevision === undefined
              ? {}
              : { sourceRevision: target.sourceRevision }),
          },
        );
        record.state = "building";
        record.indexedPracticeCount = (await tracked.status()).indexedPracticeCount;
        const result = await tracked.build({ force });
        if (result.state !== "ready" || !desired()) return "superseded";
        if (encoded && !mixed) void npu?.prepare();
        return "ready";
      };
      try {
        return await build();
      } catch (error) {
        if (!(error instanceof EmbeddingError) || error.code !== "embedding.not-loaded")
          throw error;
        if (!target.fallback || this.modelPreparation.status?.().state !== "ready") {
          const preparation = this.modelPreparation.beginModelPreparation();
          preparationId = preparation.preparationId;
          for (const context of preparationObservers) recordPreparationAcceptance(context);
          preparationObservers.length = 0;
          record.state = "preparing";
          record.preparationId = preparationId;
          await this.modelPreparation.waitModelPreparation(preparationId);
        }
        if (!desired()) return "superseded";
        if (target.fallback && !encoded && !(await npu!.prepare())) {
          operation.execution = target.fallback;
          record.profileId = target.fallback.profile.profileId;
        }
        return build();
      }
    };
    const task = this.queue
      .catch(() => undefined)
      .then(run)
      .then((outcome) => {
        record.state = outcome;
        if (outcome === "ready") record.indexedPracticeCount = record.totalPracticeCount;
        this.diagnostics.emit({
          time: new Date().toISOString(),
          level: "info",
          component: "backend",
          event: "backend.operation.completed",
          operationId,
          count: record.indexedPracticeCount,
          ...(outcome === "ready" ? {} : { code: "superseded" }),
        });
      })
      .catch(async (error: unknown) => {
        const status = await this.progress(operation)
          .status()
          .catch(() => ({ indexedPracticeCount: 0 }));
        const failureCode = publicFailureCode(error);
        record.state = "failed";
        record.error = failureCode;
        record.indexedPracticeCount = status.indexedPracticeCount;
        record.totalPracticeCount = target.corpus.practices.length;
        this.diagnostics.emit({
          time: new Date().toISOString(),
          level: "error",
          component: "backend",
          event: "backend.operation.failed",
          operationId,
          count: status.indexedPracticeCount,
          code: failureCode,
          error,
        });
        throw error;
      });
    this.queue = task.catch(() => undefined);
    const operation: SemanticOperation = {
      operationId,
      key,
      corpus: target.corpus,
      cacheRoot: target.cacheRoot,
      execution: target.execution,
      task,
      attachPreparationDiagnostics,
    };
    this.operations.set(key, operation);
    void task
      .finally(async () => {
        if (this.operations.get(key) === operation) this.operations.delete(key);
        if (this.desiredTargetBySlot.get(target.targetSlotId) === key)
          this.desiredTargetBySlot.delete(target.targetSlotId);
        if (this.operations.size === 0) await this.onIndexActivityChange?.(false);
      })
      .catch(() => {
        // A failed clear remains conservative: activity inspection will defer recovery.
      });
    return operation;
  }

  private async queryTarget(
    target: SemanticTarget,
    query: QueryRequest,
    policy: QueryPolicy,
    diagnosticContext?: PreparationDiagnosticContext,
  ): Promise<ContentAddressedSemanticQueryResult> {
    let execution = target.execution;
    let queryEmbedding = this.queryEmbeddingFor(execution, policy.signal);
    let progress = this.progress(target, queryEmbedding);
    const complete = async () => {
      const services = createContentAddressedSemanticServices(
        target.corpus,
        target.cacheRoot,
        execution,
        queryEmbedding,
        policy.ranking,
        target.targetSlotId,
      );
      const result = await services.query.query(services.root, query);
      return {
        ...result,
        ranking: policy.ranking,
        ...(target.corpus.practices.length === 0 ? { emptyReason: "corpus-empty" as const } : {}),
      };
    };

    // Fast path: attempt the ready artifact directly to avoid opening active.sqlite twice on warm queries.
    try {
      const readyResult = await complete();
      // Guard against a tampered 0-row active.sqlite masquerading as complete for a non-empty corpus.
      if (
        target.corpus.practices.length === 0 ||
        readyResult.results.length > 0 ||
        (await progress.status()).state === "ready"
      ) {
        return this.withContext(target, readyResult);
      }
    } catch (error) {
      if (
        !(error instanceof SemanticIndexNotReadyError) &&
        !(error instanceof SemanticIndexIncompatibleError) &&
        !(error instanceof SemanticIndexQueryError) &&
        !(error instanceof SemanticIndexError)
      ) {
        throw error;
      }
      // If active.sqlite is actually ready (e.g., query-time error on a valid artifact), surface the error.
      if (
        (error instanceof SemanticIndexQueryError || error instanceof SemanticIndexError) &&
        (await progress.status()).state === "ready"
      ) {
        throw error;
      }
    }

    const previousFailure = this.unrecoveredEmbeddingFailure(target);
    if (previousFailure !== undefined) throwIndexOperationFailure(previousFailure);
    const operation = await this.start(target, false, diagnosticContext);
    if (policy.maxWaitMs > 0) {
      await waitForCompletionOrDeadline(
        operation.task.catch(() => undefined),
        Date.now() + policy.maxWaitMs,
      );
    }
    if (operation.execution.profile.profileId !== execution.profile.profileId) {
      execution = operation.execution;
      queryEmbedding = this.queryEmbeddingFor(execution, policy.signal);
      progress = this.progress(operation, queryEmbedding);
    }
    const pending = async (): Promise<ContentAddressedSemanticQueryResult> => {
      const observed = await this.indexOperation(operation.operationId);
      if (observed?.state === "failed") throwIndexOperationFailure(observed);
      if (observed?.state === "preparing")
        return this.withContext(target, {
          state: "preparing",
          preparationId: observed.preparationId,
        });
      const status = await progress.status();
      if (status.state === "ready") return this.withContext(target, await complete());
      return this.withContext(target, {
        state: "indexing",
        operationId: operation.operationId,
        indexedPracticeCount: status.indexedPracticeCount,
        totalPracticeCount: status.totalPracticeCount,
      });
    };
    const available = await progress.status();
    if (available.state === "ready") {
      return this.withContext(target, await complete());
    }
    // Do not spend the single local model slot on a query embedding when the
    // caller cannot accept the resulting partial coverage anyway. This keeps
    // strict queries observational while a document batch continues indexing.
    if (
      policy.minCoveragePercent === 100 ||
      available.state !== "indexing" ||
      available.indexedPracticeCount === 0 ||
      available.indexedPracticeCount * 100 <
        available.totalPracticeCount * policy.minCoveragePercent
    ) {
      return pending();
    }
    let partial: Awaited<ReturnType<ContentAddressedSemanticProgressService["queryPartial"]>>;
    try {
      partial = await progress.queryPartial(query);
    } catch (error) {
      if (!(error instanceof EmbeddingError) || error.code !== "embedding.not-loaded") {
        // Publication may atomically replace progress.sqlite after the status
        // check and before opening its reader. Recover by observing ready state.
        if ((await progress.status()).state === "ready") {
          return this.withContext(target, await complete());
        }
        throw error;
      }
    }
    if (
      partial !== undefined &&
      partial.indexedPracticeCount * 100 >= partial.totalPracticeCount * policy.minCoveragePercent
    ) {
      return this.withContext(target, {
        ...partial.result,
        ranking: "vector",
        indexedPracticeCount: partial.indexedPracticeCount,
        totalPracticeCount: partial.totalPracticeCount,
        operationId: operation.operationId,
      });
    }
    return pending();
  }

  private withContext<T extends ContentAddressedSemanticQueryResult>(
    target: SemanticTarget,
    result: T,
  ): T {
    if (target.context === undefined || "context" in result) return result;
    return { ...result, context: target.context } as unknown as T;
  }

  private unrecoveredEmbeddingFailure(
    target: SemanticTarget,
  ): Extract<IndexOperation, { readonly state: "failed" }> | undefined {
    const record = this.latestRecordByKey.get(this.operationKey(target));
    if (record?.state !== "failed" || record.profileId !== target.execution.profile.profileId)
      return undefined;
    const operation = this.toIndexOperation(record);
    if (operation.state !== "failed") return undefined;
    if (!embeddingErrorCodes.includes(operation.error as (typeof embeddingErrorCodes)[number])) {
      return undefined;
    }
    // A successful explicit `model load` makes the old embedding failure recoverable.
    // Ordinary repeated queries keep reporting the same failure instead of creating a retry loop.
    if (this.modelPreparation.status?.().state === "ready") {
      return undefined;
    }
    return operation;
  }

  private async queryCurrent(
    resolve: () => Promise<SemanticTarget>,
    query: QueryRequest,
    policy: QueryPolicy,
    diagnosticContext?: PreparationDiagnosticContext,
    attempts = 0,
  ): Promise<ContentAddressedSemanticQueryResult> {
    const target = await resolve();
    const result = await this.queryTarget(target, query, policy, diagnosticContext);
    if (await target.isCurrent()) return result;
    if (attempts === 0) return this.queryCurrent(resolve, query, policy, diagnosticContext, 1);
    const latest = await resolve();
    const operation = await this.start(latest, false, diagnosticContext);
    const status = await this.progress(latest).status();
    return this.withContext(latest, {
      state: "indexing",
      operationId: operation.operationId,
      indexedPracticeCount: status.indexedPracticeCount,
      totalPracticeCount: status.totalPracticeCount,
    });
  }

  async query(
    root: StorageRoot,
    target: ContentAddressedTargetRequest,
    query: QueryRequest,
    policy: QueryPolicy,
    diagnosticContext?: PreparationDiagnosticContext,
  ): Promise<ContentAddressedSemanticQueryResult> {
    return this.queryCurrent(
      () => this.resolveTarget(root, target),
      query,
      policy,
      diagnosticContext,
    );
  }

  private async buildTarget(
    target: SemanticTarget,
    force: boolean,
    diagnosticContext?: PreparationDiagnosticContext,
  ): Promise<IndexOperation> {
    const status = await this.indexStatusForTarget(target);
    if (!force && status.state === "ready") {
      return { operationId: randomUUID(), state: "ready", index: status };
    }
    const operation = await this.start(target, force, diagnosticContext);
    const record = this.recordsById.get(operation.operationId);
    return this.toIndexOperation(
      record ?? {
        operationId: operation.operationId,
        key: operation.key,
        targetSlotId: target.targetSlotId,
        profileId: target.execution.profile.profileId,
        state: "queued",
        indexedPracticeCount: 0,
        totalPracticeCount: target.corpus.practices.length,
      },
    );
  }
  async indexStatus(
    root: StorageRoot,
    target: ContentAddressedTargetRequest,
  ): Promise<IndexStatus> {
    return this.indexStatusForTarget(await this.resolveTarget(root, target));
  }
  async build(
    root: StorageRoot,
    target: ContentAddressedTargetRequest,
    diagnosticContext?: PreparationDiagnosticContext,
  ): Promise<IndexOperation> {
    return this.buildTarget(await this.resolveTarget(root, target), false, diagnosticContext);
  }
  async rebuild(
    root: StorageRoot,
    target: ContentAddressedTargetRequest,
    diagnosticContext?: PreparationDiagnosticContext,
  ): Promise<IndexOperation> {
    return this.buildTarget(await this.resolveTarget(root, target, true), true, diagnosticContext);
  }

  async indexOperation(operationId: string): Promise<IndexOperation | undefined> {
    const record = this.recordsById.get(operationId);
    if (record === undefined) return undefined;
    // The writer reports each committed batch. Opening progress.sqlite here can block its
    // final rename on Windows while a client is observing the operation.
    return this.toIndexOperation(record);
  }

  private toIndexOperation(record: OperationStateRecord): IndexOperation {
    const { indexedPracticeCount, totalPracticeCount } = record;
    if (record.state === "ready") {
      return {
        operationId: record.operationId,
        state: "ready",
        index: {
          state: "ready" as const,
          profileId: record.profileId,
          vectorCount: indexedPracticeCount,
        },
      };
    }
    if (record.state === "failed") {
      return {
        operationId: record.operationId,
        state: "failed",
        error: record.error ?? "backend.failed",
      };
    }
    if (record.state === "queued") {
      return {
        operationId: record.operationId,
        state: "queued",
        indexedPracticeCount,
        totalPracticeCount,
      };
    }
    if (record.state === "preparing" && record.preparationId !== undefined) {
      return {
        operationId: record.operationId,
        state: "preparing",
        preparationId: record.preparationId,
        indexedPracticeCount,
        totalPracticeCount,
      };
    }
    return {
      operationId: record.operationId,
      state: "building",
      indexedPracticeCount,
      totalPracticeCount,
    };
  }
  async waitForIdle(deadline?: number): Promise<void> {
    const task = this.queue;
    if (deadline === undefined) return task;
    await waitForCompletionOrDeadline(task, deadline);
  }
}

function isPending(state: OperationStateRecord["state"]): boolean {
  return state === "queued" || state === "preparing" || state === "building";
}

function publicFailureCode(error: unknown): IndexOperationErrorCode {
  if (error instanceof EmbeddingError) return error.code;
  if (error instanceof StoreBusyError) return "store.busy";
  if (error instanceof StoreRecoveryRequiredError) return "store.recovery-required";
  return "backend.failed";
}

function throwIndexOperationFailure(
  operation: Extract<IndexOperation, { readonly state: "failed" }>,
): never {
  if (embeddingErrorCodes.includes(operation.error as (typeof embeddingErrorCodes)[number])) {
    throw new EmbeddingError(operation.error as (typeof embeddingErrorCodes)[number]);
  }
  if (operation.error === "store.busy") throw new StoreBusyError("The local Pack store is busy.");
  if (operation.error === "store.recovery-required") throw new StoreRecoveryRequiredError();
  throw new BackendError("backend.failed");
}
