const path = require("path");
const webpack = require("webpack");
const dotenv = require("dotenv");
const CopyPlugin = require("copy-webpack-plugin");
const HtmlPlugin = require("html-webpack-plugin");
const { CleanWebpackPlugin } = require("clean-webpack-plugin");

dotenv.config();

module.exports = {
  entry: {
    popup: path.resolve("src/popup/popup.tsx"),
    options: path.resolve("src/options/options.tsx"),
    background: path.resolve("src/background/background.ts"),
    contentScript: path.resolve("src/contentScript/contentScript.tsx"),
    sidepanel: path.resolve("src/sidepanel/sidepanel.tsx"),
  },
  module: {
    rules: [
      {
        test: /\.tsx?$/,
        use: "ts-loader",
        exclude: /node_modules/,
      },
      {
        test: /\.s?css$/i,
        use: ["style-loader", "css-loader", "sass-loader"],
      },
      {
        test: /\.(jpg|jpeg|png|woff|woff2|eot|ttf|svg)$/,
        type: "asset/resource",
      },
    ],
  },
  resolve: {
    extensions: [".tsx", ".ts", ".js"],
  },
  plugins: [
    new CleanWebpackPlugin({
      cleanStaleWebpackAssets: false,
    }),
    new webpack.DefinePlugin({
      __GOOGLE_CLIENT_ID__: JSON.stringify(process.env.GOOGLE_CLIENT_ID || ""),
      __GOOGLE_PICKER_API_KEY__: JSON.stringify(
        process.env.GOOGLE_PICKER_API_KEY || ""
      ),
    }),
    new CopyPlugin({
      patterns: [
        {
          from: path.resolve("src/static"),
          to: path.resolve("dist"),
        },
      ],
    }),
    ...getHtmlPlugins(["popup", "options", "sidepanel"]),
  ],
  output: {
    filename: "[name].js",
    path: path.resolve("dist"),
  },
  optimization: {
    splitChunks: {
      chunks(chunk) {
        return chunk.name !== "contentScript" && chunk.name !== "background";
      },
    },
  },
};

function getHtmlPlugins(chunks) {
  const titles = {
    popup: "YouTube Bookmarker",
    options: "YouTube Bookmarker Options",
    sidepanel: "YouTube Bookmarks",
  };
  const templates = {
    options: path.resolve("src/options/options.html"),
    sidepanel: path.resolve("src/sidepanel/sidepanel.html"),
  };

  return chunks.map((chunk) => {
    const options = {
      title: titles[chunk] || "YouTube Bookmarker",
      filename: `${chunk}.html`,
      chunks: [chunk],
    };

    if (templates[chunk]) {
      options.template = templates[chunk];
    }

    return new HtmlPlugin(options);
  });
}
