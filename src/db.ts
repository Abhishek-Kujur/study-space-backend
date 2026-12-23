import fs from "fs";
import mysql from "mysql2/promise";
import dotenv from "dotenv";

dotenv.config();

function buildSslConfig() {
  if (process.env.DB_SSL !== "true") return undefined;

  const ssl: { rejectUnauthorized: boolean; ca?: string } = {
    rejectUnauthorized: true,
  };

  if (process.env.DB_SSL_CA) {
    ssl.ca = fs.readFileSync(process.env.DB_SSL_CA, "utf8");
  } else if (process.env.DB_SSL_CA_PEM) {
    ssl.ca = process.env.DB_SSL_CA_PEM.replace(/\\n/g, "\n");
  }

  return ssl;
}

export const databaseOptions = {
  host: process.env.DB_HOST || "localhost",
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "library_management",
  ssl: buildSslConfig(),
  ...(process.env.DB_SSL !== "true" &&
  process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL === "true"
    ? { allowPublicKeyRetrieval: true }
    : {}),
};

const pool = mysql.createPool({
  ...databaseOptions,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
});

export const testConnection = async (): Promise<void> => {
  try {
    const connection = await pool.getConnection();
    console.log("✅ MySQL database connected successfully.");
    connection.release();
  } catch (error) {
    console.error("❌ Failed to connect to MySQL database:", error);
    process.exit(1);
  }
};

export default pool;
