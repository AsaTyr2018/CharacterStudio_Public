const { createClient } = require("redis");
const appConfig = require("../config/app");

let client = null;

function getRedis() {
  if (!client) {
    client = createClient({
      url: appConfig.redisUrl,
    });
    client.on("error", (error) => {
      console.error("[redis] client error");
      console.error(error);
    });
  }
  return client;
}

async function initRedis() {
  const redis = getRedis();
  if (!redis.isOpen) {
    await redis.connect();
  }
  await redis.ping();
  return redis;
}

module.exports = {
  getRedis,
  initRedis,
};
