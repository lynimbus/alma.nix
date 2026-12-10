/**
 * Custom error types for alma-memory.
 */

export class MemoryError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "MemoryError";
  }
}

export class MemoryValidationError extends MemoryError {
  constructor(message, options) {
    super(message, options);
    this.name = "MemoryValidationError";
  }
}

export class GitStoreError extends MemoryError {
  constructor(message, options) {
    super(message, options);
    this.name = "GitStoreError";
  }
}
