#!/usr/bin/env ruby
# App Store Connect API, for the release script: `scripts/asc.rb GET /v1/apps?filter[bundleId]=ai.example.forge`,
# `scripts/asc.rb PATCH /v1/betaGroups/<id> '<json>'`. Reads the key id and issuer from ~/.config/forge-apple/asc.json and
# the key from ~/.appstoreconnect/private_keys/AuthKey_<id>.p8; prints the JSON answer. Never prints the key or token.
require 'json'
require 'openssl'
require 'base64'
require 'net/http'
require 'uri'

method, path, body = ARGV
abort 'usage: asc.rb GET|POST|PATCH|DELETE <path> [json]' unless method && path
conf = JSON.parse(File.read(File.expand_path('~/.config/forge-apple/asc.json')))
key = OpenSSL::PKey.read(File.read(File.expand_path("~/.appstoreconnect/private_keys/AuthKey_#{conf['key_id']}.p8")))
b64 = ->(s) { Base64.urlsafe_encode64(s, padding: false) }
now = Time.now.to_i
input = "#{b64.(JSON.generate(alg: 'ES256', kid: conf['key_id'], typ: 'JWT'))}.#{b64.(JSON.generate(iss: conf['issuer_id'], iat: now, exp: now + 900, aud: 'appstoreconnect-v1'))}"
der = OpenSSL::ASN1.decode(key.sign(OpenSSL::Digest::SHA256.new, input))
raw = der.value.map { |n| n.value.to_s(2).rjust(32, "\0")[-32, 32] }.join
uri = URI("https://api.appstoreconnect.apple.com#{path}")
req = Net::HTTP.const_get(method.capitalize).new(uri)
req['Authorization'] = "Bearer #{input}.#{b64.(raw)}"
if body
  req['Content-Type'] = 'application/json'
  req.body = body
end
res = Net::HTTP.start(uri.host, uri.port, use_ssl: true) { |h| h.request(req) }
puts res.body.to_s.empty? ? JSON.generate(status: res.code.to_i) : res.body
exit(res.code.to_i < 300 ? 0 : 1)
