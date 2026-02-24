#!/usr/bin/env bash
# Generate a heartbeat secret in the format: hbs_<32-char hex>
echo "hbs_$(openssl rand -hex 16)"
