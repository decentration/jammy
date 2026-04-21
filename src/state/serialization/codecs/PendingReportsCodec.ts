import { Codec, u32 } from "scale-ts";
import { concatAll } from "../../../codecs";
import { ReportCodec } from "../../../codecs/ReportCodec";
import { decodeWithBytesUsed } from "../../../codecs/utils";
import { Report } from "../../../types/types";

export type PendingReport = { r: Report; t: number } | null;
export type PendingReports = PendingReport[];


// GP D.2 C(10): E([¿(r, E4(t)) | (r, t) ≺ ρ])
// Each pending report is either null (0x00) or present (0x01 + Report + u32 timeout).
export const PendingReportsCodec: Codec<PendingReports> = [
  // ENCODER
  (pendingReports: PendingReports): Uint8Array => {
    const encodedItems = pendingReports.map((report) => {
      if (report === null) {
        return new Uint8Array([0x00]);
      } else {
        const { r, t } = report;
        const encReport = ReportCodec.enc(r);
        const encTimeout = u32.enc(t);
        return concatAll(new Uint8Array([0x01]), encReport, encTimeout);
      }
    });

    return concatAll(...encodedItems);
  },

  // DECODER
  (data: Uint8Array): PendingReports => {
    const reports: PendingReports = [];
    let offset = 0;

    while (offset < data.length) {
      const flag = data[offset];
      offset += 1;

      if (flag === 0x00) {
        reports.push(null);
      } else if (flag === 0x01) {
        const { value: r, bytesUsed: reportBytes } = decodeWithBytesUsed(
          ReportCodec,
          data.slice(offset)
        );
        offset += reportBytes;

        if (offset + 4 > data.length) {
          throw new Error("Not enough data to decode PendingReport timeout");
        }
        const t = u32.dec(data.slice(offset, offset + 4));
        offset += 4;

        reports.push({ r, t });
      } else {
        throw new Error(`Unknown presence flag (0x${flag.toString(16)}) in PendingReports`);
      }
    }

    return reports;
  },
] as unknown as Codec<PendingReports>;

PendingReportsCodec.enc = PendingReportsCodec[0];
PendingReportsCodec.dec = PendingReportsCodec[1];
