import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const webpack = require("webpack");

const outDir = mkdtempSync(path.join(os.tmpdir(), "yb-test-build-"));

function buildBundles() {
  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: "development",
      target: "node",
      devtool: false,
      entry: {
        driveSync: path.resolve("src/utils/driveSync.ts"),
        markdown: path.resolve("src/components/MarkdownRenderer.tsx"),
      },
      output: {
        path: outDir,
        filename: "[name].cjs",
        library: { type: "commonjs2" },
      },
      externals: {
        react: "commonjs react",
        "react-dom": "commonjs react-dom",
      },
      resolve: {
        extensions: [".tsx", ".ts", ".js"],
        alias: {
          [path.resolve("src/components/markdown.scss")]: false,
        },
      },
      module: {
        rules: [
          { test: /\.tsx?$/, use: "ts-loader", exclude: /node_modules/ },
        ],
      },
      plugins: [
        new webpack.DefinePlugin({
          __GOOGLE_CLIENT_ID__: JSON.stringify(""),
          __GOOGLE_PICKER_API_KEY__: JSON.stringify(""),
        }),
      ],
    });

    compiler.run((err, stats) => {
      if (err) {
        compiler.close(() => reject(err));
        return;
      }
      if (stats.hasErrors()) {
        const message = stats.toString({ colors: false });
        compiler.close(() => reject(new Error(message)));
        return;
      }
      compiler.close(() => resolve());
    });
  });
}

try {
  await buildBundles();
  const nodeModulesPath = path.resolve("node_modules");
  const env = {
    ...process.env,
    TEST_BUILD_DIR: outDir,
    NODE_PATH: process.env.NODE_PATH
      ? `${nodeModulesPath}${path.delimiter}${process.env.NODE_PATH}`
      : nodeModulesPath,
  };
  const res = spawnSync(
    process.execPath,
    ["--test", "tests/driveSync.test.mjs", "tests/markdown.test.mjs"],
    { stdio: "inherit", env }
  );
  process.exitCode = res.status ?? 1;
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
