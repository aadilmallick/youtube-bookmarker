const { merge } = require("webpack-merge");
const TerserPlugin = require("terser-webpack-plugin");
const common = require("./webpack.common.js");

module.exports = merge(common, {
  mode: "production",
  optimization: {
    minimizer: [
      new TerserPlugin({
        terserOptions: {
          compress: {
            // Prevents Terser 5.51+ from mis-inlining React 18 production scheduler/fiber helpers
            inline: false,
          },
        },
      }),
    ],
  },
});
