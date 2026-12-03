#!/usr/bin/env node
// Fetch the built-in AI engine (llama.cpp's llama-server) into
// dist/llama_server — `node scripts/fetch-llama-server.js`.
//
// The build is pinned and checked against the SHA-256 GitHub publishes for
// it, so every release ships the same engine. To update: change BUILD and
// SHA256 (gh api repos/ggml-org/llama.cpp/releases/tags/<build> shows the
// asset's digest), re-run, and test the built-in provider before releasing.
//
// Windows: the Vulkan build — one binary for NVIDIA, AMD and Intel GPUs, no
// CUDA version to match. Only llama-server and its libraries are kept.
// macOS: the Metal build (Apple Silicon arm64) — same pinned llama.cpp build,
// GPU acceleration via Metal is baked in (no CUDA/Vulkan variant to pick).
// Linux x64 (the home-server Docker image): LLAMA_VARIANT picks the build —
//   cuda   (default) NVIDIA, CUDA 12.8; the image's CUDA runtime supplies
//          libcudart/cuBLAS, so the separate "cudart" bundle isn't needed
//   vulkan NVIDIA, AMD or Intel through Vulkan
//   cpu    no GPU
// LLAMA_OUT_DIR overrides where it lands (default dist/llama_server).

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const BUILD = 'b11750';
// Same layout for every Linux tarball: everything under llama-<build>/.
// Keep the server, its shared libraries (ggml backends and libmtmd for photo
// description are dlopen'd) and the licence.
const linuxAsset = (file, sha256) => ({
  file, sha256, strip: 1,
  keep: (f) => f === 'llama-server' || /\.so(\.|$)/.test(f) || f.startsWith('LICENSE'),
});
const LINUX = {
  cuda: linuxAsset(`llama-${BUILD}-bin-ubuntu-cuda-12.8-x64.tar.gz`, 'e876cc69e563bacc138d25e7ea85bd3c3e68c3d02bab3e2ebebbbeb524bcde56'),
  vulkan: linuxAsset(`llama-${BUILD}-bin-ubuntu-vulkan-x64.tar.gz`, '3ffbd42f5c376b2e7c9934ec2d10f835b6bbfea6a19ff4339cf6807d555f80a9'),
  cpu: linuxAsset(`llama-${BUILD}-bin-ubuntu-x64.tar.gz`, '152e33221c9c9d37816a8ee9943f8d87339199197c80cb692559c9756b2027d8'),
};

const ASSETS = {
  win32: {
    file: `llama-${BUILD}-bin-win-vulkan-x64.zip`,
    sha256: 'e59d478097631474361df58c5b5b81a31c5d91d81401ee20a4cbda0a0c4faaf0',
    keep: (f) => f === 'llama-server.exe' || f === 'llama-server-impl.dll' || (f.endsWith('.dll') && !f.endsWith('-impl.dll')) || f.startsWith('LICENSE'),
  },
  darwin: {
    // Apple Silicon (arm64) Metal build of the same pinned llama.cpp build.
    file: `llama-${BUILD}-bin-macos-arm64.tar.gz`,
    sha256: '39468fedd93462b119b2bc84b2d441ee583a5bcfcf4fc4a59acbcc68854c2fe2',
    // The tarball nests everything under `llama-${BUILD}/`; strip that leading
    // directory so files land flat in outDir like the Windows zip does, where
    // builtinLlm.js expects `<llama_server>/llama-server`.
    strip: 1,
    // Keep the server binary, every shared library, and the licence; drop the
    // other standalone CLI tools (llama-cli, llama-bench, ggml-rpc-server, …).
    // We keep ALL .dylib files — the ggml backends (incl. libggml-metal for GPU)
    // and libmtmd (vision / photo description) are dlopen'd at runtime, so an
    // allowlist risks dropping a dependency that otool -L wouldn't reveal.
    keep: (f) => f === 'llama-server' || f.endsWith('.dylib') || f.startsWith('LICENSE'),
  },
};
const LICENSE_URL = `https://raw.githubusercontent.com/ggml-org/llama.cpp/${BUILD}/LICENSE`;

const root = path.resolve(__dirname, '..');
const outDir = process.env.LLAMA_OUT_DIR ? path.resolve(process.env.LLAMA_OUT_DIR) : path.join(root, 'dist', 'llama_server');

function download(url, dest) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'liminal-build' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(download(res.headers.location, dest));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`${url} → HTTP ${res.statusCode}`)); }
      const out = fs.createWriteStream(dest);
      res.pipe(out);
      out.on('finish', () => out.close(resolve));
      out.on('error', reject);
    }).on('error', reject);
  });
}

async function main() {
  let asset = ASSETS[process.platform];
  if (process.platform === 'linux') {
    if (process.arch !== 'x64') throw new Error(`No pinned llama-server build for linux-${process.arch} yet.`);
    const variant = process.env.LLAMA_VARIANT || 'cuda';
    asset = LINUX[variant];
    if (!asset) throw new Error(`LLAMA_VARIANT must be one of: ${Object.keys(LINUX).join(', ')}`);
  }
  if (!asset) throw new Error(`No pinned llama-server build for ${process.platform} yet.`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-server-'));
  const zip = path.join(tmp, asset.file);
  console.log(`[llama] downloading ${asset.file}`);
  await download(`https://github.com/ggml-org/llama.cpp/releases/download/${BUILD}/${asset.file}`, zip);

  const sha = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
  if (sha !== asset.sha256) throw new Error(`checksum mismatch for ${asset.file}: got ${sha}`);
  console.log('[llama] checksum OK');

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  // Windows' own bsdtar (System32) reads zips and drive-letter paths; a GNU tar
  // earlier on PATH (Git Bash) takes "C:" for a remote host.
  const winTar = process.env.SystemRoot && path.join(process.env.SystemRoot, 'System32', 'tar.exe');
  const tar = winTar && fs.existsSync(winTar) ? winTar : 'tar';
  const stripArgs = asset.strip ? [`--strip-components=${asset.strip}`] : [];
  execFileSync(tar, ['-xf', zip, '-C', outDir, ...stripArgs], { stdio: 'inherit' });
  for (const f of fs.readdirSync(outDir)) {
    if (!asset.keep(f)) fs.rmSync(path.join(outDir, f), { recursive: true, force: true });
  }
  // llama.cpp is MIT-licensed; its licence travels with the binaries.
  await download(LICENSE_URL, path.join(outDir, 'LICENSE-llama.cpp'));
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`[llama] ready in ${path.relative(root, outDir)} (${fs.readdirSync(outDir).length} files, build ${BUILD})`);
}

main().catch((err) => { console.error(`[llama] ${err.message}`); process.exit(1); });
