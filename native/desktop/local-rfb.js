// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import RFB from '@novnc/novnc';
import {localEncodings} from './vnc-encodings.ts';
// noVNC 1.7 has no public encoding-preference option. Adapt its negotiation
// message only in the native app; retain its decoders, resize, cursor and
// clipboard support. The wire negotiation is exercised by performance.cjs.
const sendEncodings = RFB.messages.clientEncodings;
RFB.messages.clientEncodings = (socket, encodings) => sendEncodings(socket, localEncodings(encodings));
export default RFB;
