import { StoreBusyError, StoreRecoveryRequiredError, UnknownPackError } from "@lorelum/engine";

import { CliError, cliErrorCodes, frameworkErrorCodes } from "../runtime/errors.js";

/** Error allowlist for the LocalStore-backed Pack catalog command. */
export const listErrorCodes = Object.freeze([
  ...frameworkErrorCodes,
  cliErrorCodes.storeBusy,
  cliErrorCodes.storeRecoveryRequired,
  cliErrorCodes.packNotInstalled,
]);

/** Re-throw a mapped CliError, a list domain error, or a Store error verbatim. */
export function throwListVisibleError(error: unknown): never {
  if (error instanceof CliError) throw error;
  if (error instanceof UnknownPackError) {
    throw new CliError(
      cliErrorCodes.packNotInstalled,
      "The requested Pack is not installed.",
      undefined,
      { cause: error },
    );
  }
  if (error instanceof StoreBusyError) {
    throw new CliError(cliErrorCodes.storeBusy, "The local Pack store is busy.", undefined, {
      cause: error,
    });
  }
  if (error instanceof StoreRecoveryRequiredError) {
    throw new CliError(
      cliErrorCodes.storeRecoveryRequired,
      "The local Pack store requires recovery.",
      undefined,
      { cause: error },
    );
  }
  throw error;
}
