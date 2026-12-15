/** An observation, not permission to change provider/model or replay work. */
export interface FaultDomainSignal {
  /** Opaque provider/model/credential-scope fingerprint; never raw secrets. */
  readonly faultDomain: string;
  /** Consecutive failures observed in this exact fault domain. */
  readonly consecutiveFailures: number;
  /** Unix milliseconds; null means no success has been observed. */
  readonly lastSuccessAtMs: number | null;
  /** Unix milliseconds at which this observation was made. */
  readonly observedAtMs: number;
  /** Validity window in milliseconds from observedAtMs (exclusive upper bound).
   * Missing, expired or future-dated observations must be treated as unknown.
   */
  readonly freshnessMs: number;
}

export interface FaultDomainSignalProvider {
  /** null is unknown/unavailable, never evidence of health or failure. */
  read(faultDomain: string): FaultDomainSignal | null;
}

/** Phase 1 placeholder: no detection, timers, credential reads or external I/O. */
export class UnknownFaultDomainSignalProvider implements FaultDomainSignalProvider {
  read(_faultDomain: string): FaultDomainSignal | null {
    return null;
  }
}
