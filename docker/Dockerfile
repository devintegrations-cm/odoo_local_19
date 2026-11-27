# Imagen local de Odoo 19 para este repo: la oficial más las dependencias de Python
# que faltan en ella. Hoy solo google-auth, que pide cloud_storage_google (y por lo
# tanto cloud_storage_archive). Sin esto, `odoo19.sh install|test` corre en un
# contenedor sin google-auth y el módulo no instala.
FROM odoo:19.0

USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3-google-auth \
    && rm -rf /var/lib/apt/lists/*
USER odoo
