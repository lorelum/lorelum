/** Raised by `install` when a Pack is already installed with a different artifact. */
export class UpgradeRequiredError extends Error {
  constructor(
    readonly packName: string,
    readonly currentArtifactDigest: string,
    readonly candidateArtifactDigest: string,
  ) {
    super(`Pack "${packName}" is already installed with a different artifact; use upgrade instead`);
    this.name = "UpgradeRequiredError";
  }
}

/** Raised by `upgrade` / `uninstall` when the target Pack is not active. */
export class PackNotInstalledError extends Error {
  constructor(readonly packName: string) {
    super(`Pack "${packName}" is not installed`);
    this.name = "PackNotInstalledError";
  }
}

/** Raised when a Pack's recorded update source changed before an update committed. */
export class PackUpdateSourceChangedError extends Error {
  constructor(readonly packName: string) {
    super(`Pack "${packName}" update source changed before commit; re-run the command`);
    this.name = "PackUpdateSourceChangedError";
  }
}

/** Raised by point reads when a caller passes an invalid Practice ID. */
export class InvalidPracticeIdError extends Error {
  constructor(message = "Practice ID is invalid") {
    super(message);
    this.name = "InvalidPracticeIdError";
  }
}

/** Raised when the Store advances while a derived index is verifying or publishing. */
export class StoreSnapshotChangedError extends Error {
  constructor(message = "LocalStore snapshot changed before the operation completed") {
    super(message);
    this.name = "StoreSnapshotChangedError";
  }
}
