import "reflect-metadata";
import { Container } from "inversify";
import { InversifyExpressServer } from "inversify-express-utils";
import { bindings } from "./inversify.config.js";
import express from "express";
import { CustomAuthProvider } from "@churchapps/apihelper";
import cors from "cors";
import * as path from "path";
import { fileURLToPath } from "url";
import { dirname } from "path";

// ESM compatible __dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Load .env when present (local dev). Existing environment variables win, as with dotenv.
const loadEnvFile = () => {
  try {
    process.loadEnvFile();
  } catch {
    // No .env file: rely on the real environment, as dotenv did.
  }
};

export const init = async () => {
  loadEnvFile();
  const container = new Container();
  await container.loadAsync(bindings);
  const app = new InversifyExpressServer(container, null, null, null, CustomAuthProvider, false);

  const configFunction = (expApp: express.Application) => {
    // Configure CORS first
    expApp.use(
      cors({
        origin: true,
        credentials: true,
        methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
        allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With", "Accept", "Origin"]
      })
    );

    // Handle preflight requests early
    expApp.options("*", (_req, res) => {
      res.header("Access-Control-Allow-Origin", "*");
      res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, PATCH, OPTIONS");
      res.header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With, Accept, Origin");
      res.sendStatus(200);
    });

    // Only use Express body parsing when NOT in Lambda environment
    if (!process.env.AWS_LAMBDA_FUNCTION_NAME) {
      expApp.use(express.json({ limit: "10mb" }));
      expApp.use(express.urlencoded({ extended: true, limit: "10mb" }));
    }

    // Handle body parsing from @codegenie/serverless-express (for Lambda)
    expApp.use((req, _res, next) => {
      const contentType = req.headers["content-type"] || "";

      // Handle Buffer instances (most common case with serverless-express in Lambda)
      if (Buffer.isBuffer(req.body)) {
        try {
          const bodyString = req.body.toString("utf8");
          if (contentType.includes("application/json")) {
            req.body = JSON.parse(bodyString);
          } else {
            req.body = bodyString;
          }
        } catch (_e) {
          // Failed to parse Buffer body - set empty object
          req.body = {};
        }
      } else if (req.body && req.body.type === "Buffer" && Array.isArray(req.body.data)) {
        // Handle Buffer-like objects
        try {
          const bodyString = Buffer.from(req.body.data).toString("utf8");
          if (contentType.includes("application/json")) {
            req.body = JSON.parse(bodyString);
          } else {
            req.body = bodyString;
          }
        } catch (_e) {
          // Failed to parse Buffer-like body - set empty object
          req.body = {};
        }
      } else if (typeof req.body === "string" && req.body.length > 0) {
        // Handle string JSON bodies
        try {
          if (contentType.includes("application/json")) {
            req.body = JSON.parse(req.body);
          }
        } catch (_e) {
          // Failed to parse string body as JSON - leave as string
        }
      }

      next();
    });

    expApp.use("/public", express.static(path.join(__dirname, "public")));
  };

  const server = app.setConfig(configFunction).build();

  return server;
};
