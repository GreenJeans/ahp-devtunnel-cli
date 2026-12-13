// VENDORED, DO NOT EDIT. Upstream xdev/system.ts @ 51918bc4096db3d6875a2062e0c0affff11d5efb, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs
import fs from 'node:fs';
import path from 'node:path';
import { CLOSED_GATE, type GateRecords } from './authority.js';
import { LaneWriter, type AppendInput, type AppendResult, type SenderKeys } from './lane.js';
export interface SendInput extends AppendInput {
    lanesRoot: string;
    lane_id: string;
    from_domain: string;
    from_agent: string;
    to_domain: string;
    to_agent: string;
    keys: SenderKeys;
}
export class XdevSystem {
    readonly gate: GateRecords;
    private readonly clock: () => number;
    constructor(o: {
        gate?: GateRecords;
        clock?: () => number;
    } = {}) {
        this.gate = o.gate ?? CLOSED_GATE;
        this.clock = o.clock ?? Date.now;
    }
    send(input: SendInput): AppendResult {
        const dir = path.join(input.lanesRoot, input.lane_id);
        const writer = fs.existsSync(path.join(dir, 'lane.json'))
            ? LaneWriter.open(dir, input.keys, this.gate, this.clock)
            : LaneWriter.create({
                root: input.lanesRoot,
                lane_id: input.lane_id,
                from_domain: input.from_domain,
                from_agent: input.from_agent,
                to_domain: input.to_domain,
                to_agent: input.to_agent,
                classes: [input.action_class],
                keys: input.keys,
                gate: this.gate,
                clock: this.clock,
            });
        return writer.append(input);
    }
}
