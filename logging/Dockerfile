FROM node:26-alpine
WORKDIR /app
# Install the sqlite3 CLI so ad-hoc SQL queries can be run directly in the container.
RUN apk add --no-cache sqlite
COPY package.json tsconfig.json *.ts ./
COPY public ./public
# Compile the TypeScript to JavaScript, then drop the build-only packages.
RUN npm install && npm run build && npm prune --omit=dev && rm -f *.ts tsconfig.json
# /app/data holds the auto-updated GeoIP database; /app/visits holds visits.db (both Docker volumes).
RUN mkdir -p /app/data /app/visits && chown node:node /app/data /app/visits
ENV NODE_ENV=production
USER node
CMD ["node", "dist/index.js"]
