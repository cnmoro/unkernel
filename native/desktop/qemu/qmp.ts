// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import type {ChildProcessWithoutNullStreams} from 'node:child_process';

const maxMessageSize = 4 * 1024 * 1024;

export class Qmp {
    private sequence = 0;
    private pending = new Map<number, {resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>}>();
    private failure?: Error;
    private fail!: (error: Error) => void;
    readonly ready: Promise<void>;

    private child: ChildProcessWithoutNullStreams;

    constructor(child: ChildProcessWithoutNullStreams) {
        this.child = child;
        this.ready = new Promise((resolve, reject) => {
            let messageBytes = Buffer.alloc(0);
            let messageSize = 0;
            let greeted = false;
            const timer = setTimeout(() => fail(new Error('QEMU monitor did not start')), 15000);
            const fail = this.fail = (error: Error) => {
                if (this.failure) return;
                this.failure = error;
                messageBytes = Buffer.alloc(0);
                clearTimeout(timer);
                reject(error);
                for (const request of this.pending.values()) {
                    clearTimeout(request.timer);
                    request.reject(error);
                }
                this.pending.clear();
            };
            const disconnect = () => fail(new Error('QEMU monitor disconnected'));

            child.stdout.on('data', (chunk: Buffer) => {
                if (this.failure) return;
                let offset = 0;
                while (offset < chunk.length) {
                    const newline = chunk.indexOf(0x0a, offset);
                    const end = newline < 0 ? chunk.length : newline;
                    const nextSize = messageSize + end - offset;
                    if (nextSize > maxMessageSize) {
                        // Leave a running guest available for SSH shutdown and disk flush.
                        fail(new Error('QEMU monitor message exceeds the size limit'));
                        return;
                    }
                    // Keep at most one growing buffer for a split message. Pipe
                    // chunks can be short slices of much larger allocations.
                    if (nextSize > messageBytes.length) {
                        const capacity = Math.min(maxMessageSize, Math.max(nextSize, messageBytes.length * 2, 4096));
                        const grown = Buffer.allocUnsafe(capacity);
                        messageBytes.copy(grown, 0, 0, messageSize);
                        messageBytes = grown;
                    }
                    chunk.copy(messageBytes, messageSize, offset, end);
                    messageSize = nextSize;
                    if (newline < 0) return;
                    const line = messageBytes.toString('utf8', 0, messageSize);
                    messageSize = 0;
                    offset = newline + 1;
                    let message;
                    try {message = JSON.parse(line);} catch {continue;}
                    if (!message || typeof message !== 'object') continue;
                    if (message.QMP && !greeted) {
                        greeted = true;
                        clearTimeout(timer);
                        void this.command('qmp_capabilities').then(() => {
                            if (this.failure) return;
                            // The monitor can become unusable before its event handler runs.
                            if (!this.monitorOpen()) disconnect();
                            else resolve();
                        }, fail);
                    }
                    const request = this.pending.get(message.id);
                    if (!request) continue;
                    const errorDescription = message.error?.desc;
                    if (typeof errorDescription !== 'string' && !Object.hasOwn(message, 'return')) continue;
                    this.pending.delete(message.id);
                    clearTimeout(request.timer);
                    if (typeof errorDescription === 'string') request.reject(new Error(errorDescription));
                    else request.resolve(message.return);
                }
            });
            child.stdout.once('end', disconnect);
            child.stdout.once('close', disconnect);
            child.stdout.on('error', disconnect);
            child.stdin.once('close', disconnect);
            child.stdin.once('finish', disconnect);
            child.stdin.on('error', disconnect);
            child.once('exit', disconnect);
            child.on('error', () => {
                // A signal-delivery error can leave the child and monitor alive.
                if (child.pid === undefined) disconnect();
            });
        });
    }

    private monitorOpen(): boolean {
        const {exitCode, signalCode, stdin, stdout} = this.child;
        return exitCode === null && signalCode === null && !stdout.destroyed && !stdout.readableEnded && stdin.writable;
    }

    command(execute: string, args?: Record<string, unknown>): Promise<any> {
        return new Promise((resolve, reject) => {
            if (!this.failure && !this.monitorOpen()) this.fail(new Error('QEMU monitor disconnected'));
            if (this.failure) {reject(this.failure); return;}
            const id = ++this.sequence;
            const message = JSON.stringify({execute, arguments: args ?? {}, id}) + '\n';
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`QEMU monitor timeout: ${execute}`));
            }, 15000);
            this.pending.set(id, {resolve, reject, timer});
            const disconnect = (cause: unknown) => this.fail(new Error('QEMU monitor disconnected', {cause}));
            try {
                this.child.stdin.write(message, error => {
                    if (error) disconnect(error);
                });
            } catch (error) {
                disconnect(error);
            }
        });
    }
}
