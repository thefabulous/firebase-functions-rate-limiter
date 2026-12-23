/* tslint:disable:no-var-requires */
// The package.json "overrides" raise @fastify/busboy (1 -> 3) and fast-xml-parser (4 -> 5) under
// firebase-admin and @google-cloud/storage. These tests run the code paths of those consumers that
// load the overridden packages, so a breaking change in the new majors fails `npm test` on every
// CI Node version (the Node 16 leg runs unit tests only).
import * as fs from "fs";
import * as http from "http";
import { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";

import { expect } from "./_test/test_environment";

// Node module lookup from `fromDir` upwards. The packages' "exports" maps hide package.json from
// require.resolve, so walk node_modules folders the way Node does for a bare specifier.
function packageDir(pkg: string, fromDir: string): string {
    let dir = fromDir;
    while (true) {
        const candidate = path.join(dir, "node_modules", pkg);
        if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
        const parent = path.dirname(dir);
        if (parent === dir) throw new Error(`${pkg} not found from ${fromDir}`);
        dir = parent;
    }
}

function majorOf(pkg: string, fromDir: string): number {
    const pkgJson = JSON.parse(fs.readFileSync(path.join(packageDir(pkg, fromDir), "package.json"), "utf8"));
    return parseInt(String(pkgJson.version).split(".")[0], 10);
}

// Looked up inside each test, so a missing package fails its own tests, not the mocha load of all specs.
const firebaseAdminDir = () => packageDir("firebase-admin", __dirname);
const storageDir = () => packageDir("@google-cloud/storage", firebaseAdminDir());

interface AuthRequest {
    method: string;
    url: string;
    body?: unknown;
}

describe("Dependency overrides", () => {
    describe("@fastify/busboy (firebase-admin multipart responses)", () => {
        let server: http.Server;
        let port: number;
        const boundary = "batch_boundary_test";
        const parts = ["first part body", "second part body"];

        before(async () => {
            server = http.createServer((req, res) => {
                const body =
                    parts
                        .map(p => `--${boundary}\r\nContent-Type: application/http\r\n\r\n${p}\r\n`)
                        .join("") + `--${boundary}--\r\n`;
                res.writeHead(200, { "Content-Type": `multipart/mixed; boundary=${boundary}` });
                res.end(body);
            });
            await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
            port = (server.address() as AddressInfo).port;
        });

        after(async () => {
            await new Promise<void>(resolve => server.close(() => resolve()));
        });

        it("firebase-admin resolves the overridden major 3", () => {
            expect(majorOf("@fastify/busboy", firebaseAdminDir())).to.equal(3);
        });

        it("firebase-admin HttpClient splits a multipart response with busboy Dicer", async () => {
            // Absolute path: the firebase-admin exports map hides lib/utils, but HttpClient is the
            // class that calls `new busboy.Dicer({ boundary })` in production (batch messaging).
            const { HttpClient } = require(path.join(firebaseAdminDir(), "lib", "utils", "api-request.js"));
            const client = new HttpClient(null);
            const resp = await client.send({ method: "GET", url: `http://127.0.0.1:${port}/batch` });
            expect(resp.status).to.equal(200);
            expect(resp.multipart.map((b: Buffer) => b.toString())).to.deep.equal(
                parts,
            );
        });
    });

    describe("fast-xml-parser (@google-cloud/storage XML multipart upload)", () => {
        let tmpDir: string;

        before(() => {
            tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ffrl-fxp-"));
        });

        after(() => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        });

        it("@google-cloud/storage resolves the overridden major 5", () => {
            expect(majorOf("fast-xml-parser", storageDir())).to.equal(5);
        });

        it("TransferManager parses the upload id from XML and builds the completion XML", async () => {
            const { Storage, TransferManager } = require(storageDir());
            const storage = new Storage({ projectId: "test-project" });
            const requests: AuthRequest[] = [];
            // Stub the auth client that XMLMultiPartUploadHelper calls: no network, no credentials.
            storage.authClient = {
                request: async (opts: AuthRequest) => {
                    requests.push(opts);
                    if (opts.url.endsWith("?uploads")) {
                        return {
                            data:
                                `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult>` +
                                `<Bucket>b</Bucket><Key>f.txt</Key><UploadId>upload-xyz</UploadId>` +
                                `</InitiateMultipartUploadResult>`,
                            headers: {},
                        };
                    }
                    if (opts.method === "PUT") {
                        return { data: "", headers: { etag: `"etag-${requests.length}"` } };
                    }
                    return { data: "", headers: {} };
                },
            };
            const filePath = path.join(tmpDir, "f.txt");
            fs.writeFileSync(filePath, "a".repeat(10));

            const tm = new TransferManager(storage.bucket("b"));
            await tm.uploadFileInChunks(filePath, { chunkSizeBytes: 5, concurrencyLimit: 1 });

            const puts = requests.filter(r => r.method === "PUT");
            expect(puts).to.have.length(2);
            puts.forEach(r => expect(r.url).to.contain("uploadId=upload-xyz"));
            const complete = requests[requests.length - 1];
            expect(complete.url).to.contain("?uploadId=upload-xyz");
            // XMLBuilder escapes the quotes of the ETag (fast-xml-parser 4 did the same).
            expect(String(complete.body)).to.equal(
                "<CompleteMultipartUpload>" +
                    "<Part><PartNumber>1</PartNumber><ETag>&quot;etag-2&quot;</ETag></Part>" +
                    "<Part><PartNumber>2</PartNumber><ETag>&quot;etag-3&quot;</ETag></Part>" +
                    "</CompleteMultipartUpload>",
            );
        });
    });
});
