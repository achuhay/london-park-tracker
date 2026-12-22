import express, { type Express } from "express";
import fs from "fs";
import path from "path";
import { CITIES, cityFromPath, DEFAULT_CITY } from "@shared/cities";

export function serveStatic(app: Express) {
  const distPath = path.resolve(__dirname, "public");
  if (!fs.existsSync(distPath)) {
    throw new Error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`,
    );
  }

  app.use(express.static(distPath));

  // fall through to index.html if the file doesn't exist, with the title of the city whose page
  // it is (link previews in messages read the title from here, before the app has started)
  const indexPath = path.resolve(distPath, "index.html");
  app.use("/{*path}", (req, res) => {
    const city = CITIES[cityFromPath(req.originalUrl)];
    if (city.slug === DEFAULT_CITY) return res.sendFile("index.html", { root: distPath });
    const html = fs.readFileSync(indexPath, "utf8")
      .replace(CITIES[DEFAULT_CITY].challengeName, city.challengeName);
    res.type("html").set("Cache-Control", "public, max-age=0").send(html);
  });
}
