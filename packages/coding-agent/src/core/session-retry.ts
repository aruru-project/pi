/** Retry the failed step, not the conversation; each mode controls its own budget and projection. */
import { type AssistantMessage, isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { sleep } from "../utils/sleep.ts";

export type SessionRetryEvent =
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string };

export function canRetryReply(message: AssistantMessage, contextWindow: number): boolean {
	return !isContextOverflow(message, contextWindow) && isRetryableAssistantError(message);
}

export class SessionRetry {
	private wait?: AbortController;
	private readonly emit: (event: SessionRetryEvent) => void;
	private count = 0;

	constructor(emit: (event: SessionRetryEvent) => void) {
		this.emit = emit;
	}
	get attempt(): number {
		return this.count;
	}
	get waiting(): boolean {
		return this.wait !== undefined;
	}

	abort(): void {
		this.wait?.abort();
	}

	end(success: boolean, finalError?: string): void {
		if (!this.count) return;
		const attempt = this.count;
		this.count = 0;
		this.emit({ type: "auto_retry_end", success, attempt, ...(finalError === undefined ? {} : { finalError }) });
	}

	cancelled(): void {
		this.end(false, "Retry cancelled");
	}

	async prepare(
		message: AssistantMessage,
		maxAttempts: number,
		delayMs: number,
		omit: (failed: AssistantMessage) => void,
	): Promise<boolean> {
		if (this.count >= maxAttempts) return false;
		const wait = new AbortController();
		this.wait = wait;
		try {
			this.emit({
				type: "auto_retry_start",
				attempt: ++this.count,
				maxAttempts,
				delayMs,
				errorMessage: message.errorMessage || "Unknown error",
			});
			omit(message);
			try {
				await sleep(delayMs, wait.signal);
			} catch (err) {
				if (!wait.signal.aborted) throw err;
				this.cancelled();
				return false;
			}
			return true;
		} finally {
			this.wait = undefined;
		}
	}
}
