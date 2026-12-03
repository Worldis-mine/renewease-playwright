#!/bin/sh
# Creates a throwaway certificate so the backend accepts our fake server as https://api.razorpay.com.
set -e
cd /certs
[ -f truststore.p12 ] && exit 0
keytool -genkeypair -alias rzp -keyalg RSA -keysize 2048 -validity 3650 -dname "CN=api.razorpay.com" \
  -ext "SAN=dns:api.razorpay.com" -storetype PKCS12 -keystore server.p12 -storepass changeit
keytool -exportcert -rfc -alias rzp -keystore server.p12 -storepass changeit -file server.crt
keytool -importcert -noprompt -alias rzp -file server.crt -storetype PKCS12 -keystore truststore.p12 -storepass changeit
chmod a+r /certs/*
