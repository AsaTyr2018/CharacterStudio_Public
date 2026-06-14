const fs = require("fs");
const archiver = require("archiver");

function createZipArchive(outputFilePath, items) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outputFilePath);
    const archive = archiver("zip", { zlib: { level: 9 } });

    output.on("close", resolve);
    output.on("error", reject);
    archive.on("error", reject);

    archive.pipe(output);

    for (const item of items) {
      if (item.type === "file") {
        archive.file(item.source, { name: item.name });
      }
      if (item.type === "directory") {
        archive.directory(item.source, item.name);
      }
    }

    archive.finalize();
  });
}

module.exports = {
  createZipArchive,
};
