import { expect, test } from "bun:test";
import { sniffImageMime } from "../../src/feishu/transport.ts";

function fileTypeBox(major: string, ...compatible: string[]): Buffer {
	const box = Buffer.alloc(16 + compatible.length * 4);
	box.writeUInt32BE(box.length);
	box.write("ftyp" + major, 4, "ascii");
	box.write(compatible.join(""), 16, "ascii");
	return box;
}

test("Feishu media preserves AVIF/HEIC identities and does not call MP4 an image", () => {
	expect(sniffImageMime(fileTypeBox("mif1", "avif"))).toBe("image/avif");
	expect(sniffImageMime(fileTypeBox("heic", "mif1"))).toBe("image/heic");
	expect(sniffImageMime(fileTypeBox("mp42", "isom"))).toBeNull();
});
