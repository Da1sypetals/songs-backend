const path = require('path');

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  env: {
    // 前端密码配置（仅用于UI校验）
    NEXT_PUBLIC_SONGLIST_PASSWORD: process.env.SONGLIST_PASSWORD?.trim() || 'daisy2024',
  },
  webpack(config) {
    config.resolve.alias['onnxruntime-web$'] = path.join(
      __dirname,
      'node_modules/onnxruntime-web/dist/esm/ort.wasm.min.js',
    );
    return config;
  },
  async headers() {
    return [
      {
        source: '/pitch/models/:path*',
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=31536000, immutable' },
        ],
      },
      {
        source: '/pitch/ort/:path*',
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=31536000, immutable' },
        ],
      },
    ];
  },
};

module.exports = nextConfig;
