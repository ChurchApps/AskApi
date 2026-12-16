import { init } from "./app.js";
import { Environment } from "./helpers/Environment.js";

const port = process.env.SERVER_PORT;

Environment.init(process.env.APP_ENV || "dev").then(() => {
  init().then((app) => {
    app.listen(port);
  });
});
