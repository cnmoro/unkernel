// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import type {ChildProcessWithoutNullStreams} from 'node:child_process';
export class Qmp {
    private sequence = 0;
    private pending = new Map<number, {resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>}>();
    readonly ready: Promise<void>;
    private child: ChildProcessWithoutNullStreams;
    constructor(child: ChildProcessWithoutNullStreams) {
        this.child = child;
        child.stdin.on('error', () => {});
        this.ready = new Promise((resolve, reject) => {
            let buffer = '', greeted = false;
            const timer = setTimeout(() => reject(new Error('QEMU monitor did not start')), 15000);
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', (text: string) => {
                buffer += text;
                if (buffer.length > 4 * 1024 * 1024) {child.kill(); return;}
                for (;;) {
                    const newline = buffer.indexOf('\n'); if (newline < 0) break;
                    const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
                    let message; try {message = JSON.parse(line);} catch {continue;}
                    if (message.QMP && !greeted) {greeted = true; clearTimeout(timer); void this.command('qmp_capabilities').then(() => resolve(), reject);}
                    const request = this.pending.get(message.id);
                    if (request) {this.pending.delete(message.id); clearTimeout(request.timer); if (message.error) request.reject(new Error(message.error.desc)); else request.resolve(message.return);}
                }
            });
            const fail = () => {clearTimeout(timer); const error = new Error('QEMU monitor disconnected'); reject(error); for (const request of this.pending.values()) {clearTimeout(request.timer); request.reject(error);} this.pending.clear();};
            child.once('exit', fail); child.once('error', fail);
        });
    }
    command(execute: string, args?: Record<string, unknown>): Promise<any> {
        return new Promise((resolve, reject) => {
            const id = ++this.sequence;
            const timer = setTimeout(() => {this.pending.delete(id); reject(new Error(`QEMU monitor timeout: ${execute}`));}, 15000);
            this.pending.set(id, {resolve, reject, timer});
            this.child.stdin.write(JSON.stringify({execute, arguments: args ?? {}, id}) + '\n', error => {
                if (error) {clearTimeout(timer); this.pending.delete(id); reject(error);}
            });
        });
    }
}
