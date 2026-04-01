export function stripManifestHeaderIfPresent(buf: Uint8Array): Uint8Array {
    // Non-spec G manifest used in test vectors
    if (buf.length >= 3 && buf[0] === 0x47 /* 'G' */) {
      let off = 1; // G
      off += 1;    // versionByte
      const need = (n: number) => { if (off + n > buf.length) throw new Error("manifest truncated"); };
      need(1); const nameLen = buf[off++]; need(nameLen); off += nameLen;
      need(1); const verLen  = buf[off++]; need(verLen);  off += verLen;
      need(1); const licLen  = buf[off++]; need(licLen);  off += licLen;
      need(1); const authors = buf[off++];
      for (let i = 0; i < authors; i++) { need(1); const alen = buf[off++]; need(alen); off += alen; }
      return buf.slice(off);
    }

    // Compact length-prefix metadata: byte 0 = N (10 < N < 200), next N bytes are
    // text metadata (service name, version, license). Used by jam-bootstrap-service etc.
    const firstByte = buf[0];
    if (firstByte > 10 && firstByte < 200 && buf.length > firstByte + 1) {
      const possibleMeta = buf.slice(1, Math.min(firstByte + 1, 50));
      const metaStr = String.fromCharCode(...Array.from(possibleMeta).filter(b => b >= 0x20 && b <= 0x7e));
      if (metaStr.includes("jam") || metaStr.includes("test") || metaStr.includes("service")) {
        return buf.slice(firstByte + 1);
      }
    }

    return buf;
  }
  
  