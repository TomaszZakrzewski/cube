# Cube with the Db2 driver. Build it from this folder:
#   docker build -t cube-db2:latest .
ARG CUBE_IMAGE=cubejs/cube:v1.8.39

FROM ${CUBE_IMAGE} AS driver
WORKDIR /cube/db2-cubejs-driver
COPY package.json ./
# Installing ibm_db downloads the IBM ODBC and CLI Driver, which has its own IBM license.
# The @cubejs-backend/* peers are the ones already in the Cube image.
RUN npm install --omit=dev --omit=peer --legacy-peer-deps --no-audit --no-fund
COPY index.js Db2Driver.js Db2Query.js sqlText.js ./

# docker build --target test .
FROM driver AS test
RUN npm install --include=dev --legacy-peer-deps --no-audit --no-fund
COPY test ./test
RUN npx jest

FROM ${CUBE_IMAGE}
# The CLI driver needs libxml2
RUN apt-get update \
    && apt-get install -y --no-install-recommends libxml2 \
    && rm -rf /var/lib/apt/lists/*
# Not in /cube/conf, which is usually hidden by a mounted project
COPY --from=driver /cube/db2-cubejs-driver /cube/node_modules/db2-cubejs-driver
# The prebuilt binding of ibm_db does not know where the CLI driver is
RUN echo /cube/node_modules/db2-cubejs-driver/node_modules/ibm_db/installer/clidriver/lib > /etc/ld.so.conf.d/db2.conf \
    && ldconfig
# Fail the build when the native binding can not be loaded
RUN node -e "require('db2-cubejs-driver')"
