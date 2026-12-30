{{/*
Expand the name of the chart.
*/}}
{{- define "university-ecosystem.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* Fail closed without including untrusted address text in the diagnostic. */}}
{{- define "university-ecosystem.invalidTrustedProxy" -}}
{{- fail (printf "%s entries must be valid IP addresses or CIDRs" .fieldPath) -}}
{{- end -}}

{{/* Parse IPv4 octets as decimal, including zero-padded spellings. */}}
{{- define "university-ecosystem.parseTrustedProxyIPv4Octets" -}}
{{- $fieldPath := .fieldPath -}}
{{- $parts := splitList "." .address -}}
{{- if ne (len $parts) 4 -}}
  {{- include "university-ecosystem.invalidTrustedProxy" (dict "fieldPath" $fieldPath) -}}
{{- end -}}
{{- $octets := list -}}
{{- range $part := $parts -}}
  {{- if not (regexMatch "^[0-9]{1,3}$" $part) -}}
    {{- include "university-ecosystem.invalidTrustedProxy" (dict "fieldPath" $fieldPath) -}}
  {{- end -}}
  {{- $number := atoi $part -}}
  {{- if or (lt $number 0) (gt $number 255) -}}
    {{- include "university-ecosystem.invalidTrustedProxy" (dict "fieldPath" $fieldPath) -}}
  {{- end -}}
  {{- $octets = append $octets $part -}}
{{- end -}}
{{- toJson $octets -}}
{{- end -}}

{{/* Validate and canonicalize one IPv6 hextet. */}}
{{- define "university-ecosystem.normalizeTrustedProxyIPv6Hextet" -}}
{{- $fieldPath := .fieldPath -}}
{{- $hextet := lower .hextet -}}
{{- if not (regexMatch "^[0-9a-f]{1,4}$" $hextet) -}}
  {{- include "university-ecosystem.invalidTrustedProxy" (dict "fieldPath" $fieldPath) -}}
{{- end -}}
{{- $normalized := regexReplaceAll "^0+" $hextet "" -}}
{{- if eq $normalized "" -}}
  {{- "0" -}}
{{- else -}}
  {{- $normalized -}}
{{- end -}}
{{- end -}}

{{/* Parse colon-separated IPv6 hextets into normalized strings. */}}
{{- define "university-ecosystem.parseTrustedProxyIPv6Hextets" -}}
{{- $fieldPath := .fieldPath -}}
{{- $text := .text -}}
{{- $hextets := list -}}
{{- if ne $text "" -}}
  {{- range $hextet := splitList ":" $text -}}
    {{- $hextets = append $hextets (include "university-ecosystem.normalizeTrustedProxyIPv6Hextet" (dict "fieldPath" $fieldPath "hextet" $hextet)) -}}
  {{- end -}}
{{- end -}}
{{- toJson $hextets -}}
{{- end -}}

{{/*
Parse a proxy address/CIDR and return normalized classification facts.
The broad-private and IPv6 allocation checks reject complete designated blocks
and supernets covering them; narrower configured subnets remain eligible peers.
*/}}
{{- define "university-ecosystem.parseTrustedProxy" -}}
{{- $fieldPath := .fieldPath -}}
{{- $parts := splitList "/" (trim .proxy) -}}
{{- if gt (len $parts) 2 -}}
  {{- include "university-ecosystem.invalidTrustedProxy" (dict "fieldPath" $fieldPath) -}}
{{- end -}}
{{- $address := trim (index $parts 0) -}}
{{- if eq $address "" -}}
  {{- include "university-ecosystem.invalidTrustedProxy" (dict "fieldPath" $fieldPath) -}}
{{- end -}}
{{- $hasPrefix := eq (len $parts) 2 -}}
{{- $prefixText := "" -}}
{{- if $hasPrefix -}}
  {{- $prefixText = index $parts 1 -}}
  {{- if not (regexMatch "^[0-9]+$" $prefixText) -}}
    {{- include "university-ecosystem.invalidTrustedProxy" (dict "fieldPath" $fieldPath) -}}
  {{- end -}}
  {{- $prefixText = regexReplaceAll "^0+" $prefixText "" -}}
  {{- if eq $prefixText "" -}}
    {{- $prefixText = "0" -}}
  {{- end -}}
  {{- if gt (len $prefixText) 3 -}}
    {{- include "university-ecosystem.invalidTrustedProxy" (dict "fieldPath" $fieldPath) -}}
  {{- end -}}
{{- end -}}
{{- if contains ":" $address -}}
  {{- if contains "%" $address -}}
    {{- include "university-ecosystem.invalidTrustedProxy" (dict "fieldPath" $fieldPath) -}}
  {{- end -}}
  {{- if contains "." $address -}}
    {{- $addressParts := splitList ":" $address -}}
    {{- if lt (len $addressParts) 2 -}}
      {{- include "university-ecosystem.invalidTrustedProxy" (dict "fieldPath" $fieldPath) -}}
    {{- end -}}
    {{- $lastIndex := sub (len $addressParts) 1 -}}
    {{- $ipv4Text := index $addressParts $lastIndex -}}
    {{- $ipv4Octets := fromJsonArray (include "university-ecosystem.parseTrustedProxyIPv4Octets" (dict "fieldPath" $fieldPath "address" $ipv4Text)) -}}
    {{- $high := add (mul (atoi (index $ipv4Octets 0)) 256) (atoi (index $ipv4Octets 1)) -}}
    {{- $low := add (mul (atoi (index $ipv4Octets 2)) 256) (atoi (index $ipv4Octets 3)) -}}
    {{- $address = printf "%s:%x:%x" (trimSuffix (printf ":%s" $ipv4Text) $address) $high $low -}}
  {{- end -}}
  {{- if regexMatch ".*::.*::.*" $address -}}
    {{- include "university-ecosystem.invalidTrustedProxy" (dict "fieldPath" $fieldPath) -}}
  {{- end -}}
  {{- $groups := list -}}
  {{- if contains "::" $address -}}
    {{- $halves := splitList "::" $address -}}
    {{- if ne (len $halves) 2 -}}
      {{- include "university-ecosystem.invalidTrustedProxy" (dict "fieldPath" $fieldPath) -}}
    {{- end -}}
    {{- $left := fromJsonArray (include "university-ecosystem.parseTrustedProxyIPv6Hextets" (dict "fieldPath" $fieldPath "text" (index $halves 0))) -}}
    {{- $right := fromJsonArray (include "university-ecosystem.parseTrustedProxyIPv6Hextets" (dict "fieldPath" $fieldPath "text" (index $halves 1))) -}}
    {{- $missing := sub 8 (add (len $left) (len $right)) -}}
    {{- if lt $missing 1 -}}
      {{- include "university-ecosystem.invalidTrustedProxy" (dict "fieldPath" $fieldPath) -}}
    {{- end -}}
    {{- $groups = $left -}}
    {{- range $fill := until (int $missing) -}}
      {{- $groups = append $groups "0" -}}
    {{- end -}}
    {{- range $hextet := $right -}}
      {{- $groups = append $groups $hextet -}}
    {{- end -}}
  {{- else -}}
    {{- $groups = fromJsonArray (include "university-ecosystem.parseTrustedProxyIPv6Hextets" (dict "fieldPath" $fieldPath "text" $address)) -}}
    {{- if ne (len $groups) 8 -}}
      {{- include "university-ecosystem.invalidTrustedProxy" (dict "fieldPath" $fieldPath) -}}
    {{- end -}}
  {{- end -}}
  {{- $prefix := 128 -}}
  {{- if $hasPrefix -}}
    {{- $prefix = atoi $prefixText -}}
  {{- end -}}
  {{- if gt $prefix 128 -}}
    {{- include "university-ecosystem.invalidTrustedProxy" (dict "fieldPath" $fieldPath) -}}
  {{- end -}}
  {{- $isMapped := and (eq (index $groups 0) "0") (eq (index $groups 1) "0") (eq (index $groups 2) "0") (eq (index $groups 3) "0") (eq (index $groups 4) "0") (eq (index $groups 5) "ffff") -}}
  {{- $isBroadIPv6HalfSpace := eq $prefix 1 -}}
  {{- $firstHextetPadded := replace " " "0" (printf "%04s" (index $groups 0)) -}}
  {{- $hexNibbleBits := dict "0" "0000" "1" "0001" "2" "0010" "3" "0011" "4" "0100" "5" "0101" "6" "0110" "7" "0111" "8" "1000" "9" "1001" "a" "1010" "b" "1011" "c" "1100" "d" "1101" "e" "1110" "f" "1111" -}}
  {{- $firstHextetBits := printf "%s%s" (get $hexNibbleBits (substr 0 1 $firstHextetPadded)) (get $hexNibbleBits (substr 1 2 $firstHextetPadded)) -}}
  {{- $broadIPv6UniqueLocal := false -}}
  {{- if and (gt $prefix 0) (le $prefix 7) -}}
    {{- $targetBits := substr 0 $prefix "1111110" -}}
    {{- $networkBits := substr 0 $prefix $firstHextetBits -}}
    {{- $broadIPv6UniqueLocal = eq $networkBits $targetBits -}}
  {{- end -}}
  {{- $broadIPv6GlobalUnicast := false -}}
  {{- if and (gt $prefix 0) (le $prefix 3) -}}
    {{- $targetBits := substr 0 $prefix "001" -}}
    {{- $networkBits := substr 0 $prefix $firstHextetBits -}}
    {{- $broadIPv6GlobalUnicast = eq $networkBits $targetBits -}}
  {{- end -}}
  {{- $isMappedLoopback := false -}}
  {{- $isMappedNonLoopback := false -}}
  {{- $isMappedUniversal := false -}}
  {{- if $isMapped -}}
    {{- if eq $prefix 96 -}}
      {{- $isMappedUniversal = true -}}
    {{- else -}}
      {{- $group6Padded := replace " " "0" (printf "%04s" (index $groups 6)) -}}
      {{- $mappedFirstOctet := substr 0 2 $group6Padded -}}
      {{- if and (ge $prefix 104) (eq $mappedFirstOctet "7f") -}}
        {{- $isMappedLoopback = true -}}
      {{- else -}}
        {{- $isMappedNonLoopback = true -}}
      {{- end -}}
    {{- end -}}
  {{- end -}}
  {{- $allButLastZero := and (eq (index $groups 0) "0") (eq (index $groups 1) "0") (eq (index $groups 2) "0") (eq (index $groups 3) "0") (eq (index $groups 4) "0") (eq (index $groups 5) "0") (eq (index $groups 6) "0") -}}
  {{- $lastGroup := index $groups 7 -}}
  {{- $isOnlyUnspecifiedOrLoopback := and (ge $prefix 127) $allButLastZero (or (eq $lastGroup "0") (eq $lastGroup "1")) (not $isMapped) -}}
  {{- $addressBits := "" -}}
  {{- range $group := $groups -}}
    {{- range $digit := splitList "" (replace " " "0" (printf "%04s" $group)) -}}
      {{- $addressBits = printf "%s%s" $addressBits (get $hexNibbleBits $digit) -}}
    {{- end -}}
  {{- end -}}
  {{- $result := dict
    "family" "ipv6"
    "hostBits" (not (regexMatch "^0*$" (substr (int $prefix) 128 $addressBits)))
    "universal" (eq $prefix 0)
    "loopback" (or $isMappedLoopback $isOnlyUnspecifiedOrLoopback)
    "broadPrivate" false
    "broadIPv6HalfSpace" $isBroadIPv6HalfSpace
    "broadIPv6UniqueLocal" $broadIPv6UniqueLocal
    "broadIPv6GlobalUnicast" $broadIPv6GlobalUnicast
    "ipv4Mapped" $isMapped
    "mappedNonLoopback" $isMappedNonLoopback
    "mappedUniversal" $isMappedUniversal
  -}}
  {{- toJson $result -}}
{{- else -}}
  {{- $octets := fromJsonArray (include "university-ecosystem.parseTrustedProxyIPv4Octets" (dict "fieldPath" $fieldPath "address" $address)) -}}
  {{- $prefix := 32 -}}
  {{- if $hasPrefix -}}
    {{- $prefix = atoi $prefixText -}}
  {{- end -}}
  {{- if gt $prefix 32 -}}
    {{- include "university-ecosystem.invalidTrustedProxy" (dict "fieldPath" $fieldPath) -}}
  {{- end -}}
  {{- $universal := eq $prefix 0 -}}
  {{- $loopback := and (ge $prefix 8) (eq (atoi (index $octets 0)) 127) -}}
  {{- $addressBits := "" -}}
  {{- range $octet := $octets -}}
    {{- $addressBits = printf "%s%08b" $addressBits (atoi $octet) -}}
  {{- end -}}
  {{- $broadPrivate := false -}}
  {{- if not $universal -}}
    {{- $privateRanges := list (dict "prefix" 8 "bits" "00001010") (dict "prefix" 12 "bits" "101011000001") (dict "prefix" 16 "bits" "1100000010101000") -}}
    {{- range $privateRange := $privateRanges -}}
      {{- $rangePrefix := index $privateRange "prefix" -}}
      {{- if and (le $prefix $rangePrefix) (eq (substr 0 $prefix $addressBits) (substr 0 $prefix (index $privateRange "bits"))) -}}
        {{- $broadPrivate = true -}}
      {{- end -}}
    {{- end -}}
  {{- end -}}
  {{- $result := dict
    "family" "ipv4"
    "hostBits" (not (regexMatch "^0*$" (substr (int $prefix) 32 $addressBits)))
    "universal" $universal
    "loopback" $loopback
    "broadPrivate" $broadPrivate
    "broadIPv6HalfSpace" false
    "broadIPv6UniqueLocal" false
    "broadIPv6GlobalUnicast" false
    "ipv4Mapped" false
    "mappedNonLoopback" false
    "mappedUniversal" false
  -}}
  {{- toJson $result -}}
{{- end -}}
{{- end -}}

{{/* Require deployment-selected trusted proxy peers for an exposed edge route. */}}
{{- define "university-ecosystem.requireIngressProxyPeers" -}}
{{- $fieldPath := .fieldPath -}}
{{- $proxies := .proxies -}}
{{- $hasNonLoopbackPeer := false -}}
{{- $hasUniversalRoute := false -}}
{{- $hasMappedUniversal := false -}}
{{- $hasMappedNonLoopback := false -}}
{{- $hasBroadPrivateRoute := false -}}
{{- $hasBroadIPv6HalfSpace := false -}}
{{- $hasBroadIPv6UniqueLocal := false -}}
{{- $hasBroadIPv6GlobalUnicast := false -}}
{{- range $proxy := $proxies -}}
  {{- if ne (trim $proxy) "" -}}
    {{- $parsed := fromJson (include "university-ecosystem.parseTrustedProxy" (dict "fieldPath" $fieldPath "proxy" $proxy)) -}}
    {{- if get $parsed "universal" -}}
      {{- $hasUniversalRoute = true -}}
    {{- end -}}
    {{- if get $parsed "mappedUniversal" -}}
      {{- $hasMappedUniversal = true -}}
    {{- end -}}
    {{- if get $parsed "mappedNonLoopback" -}}
      {{- $hasMappedNonLoopback = true -}}
    {{- end -}}
    {{- if get $parsed "broadPrivate" -}}
      {{- $hasBroadPrivateRoute = true -}}
    {{- end -}}
    {{- if get $parsed "broadIPv6HalfSpace" -}}
      {{- $hasBroadIPv6HalfSpace = true -}}
    {{- end -}}
    {{- if get $parsed "broadIPv6UniqueLocal" -}}
      {{- $hasBroadIPv6UniqueLocal = true -}}
    {{- end -}}
    {{- if get $parsed "broadIPv6GlobalUnicast" -}}
      {{- $hasBroadIPv6GlobalUnicast = true -}}
    {{- end -}}
    {{- if and (not (get $parsed "loopback")) (not (get $parsed "mappedNonLoopback")) -}}
      {{- $hasNonLoopbackPeer = true -}}
    {{- end -}}
  {{- end -}}
{{- end -}}
{{- if $hasUniversalRoute -}}
  {{- fail (printf "%s must not trust 0.0.0.0/0 or ::/0; configure explicit ingress proxy CIDRs" $fieldPath) -}}
{{- end -}}
{{- if $hasMappedUniversal -}}
  {{- fail (printf "%s must not trust the IPv4-mapped IPv6 all-IPv4 range; use native IPv4 addresses or CIDRs" $fieldPath) -}}
{{- end -}}
{{- if $hasMappedNonLoopback -}}
  {{- fail (printf "%s contains IPv4-mapped IPv6 peers; use native IPv4 addresses or CIDRs" $fieldPath) -}}
{{- end -}}
{{- if $hasBroadPrivateRoute -}}
  {{- fail (printf "%s must not trust an RFC1918 block or a supernet covering one; use a narrower explicit ingress CIDR" $fieldPath) -}}
{{- end -}}
{{- if $hasBroadIPv6HalfSpace -}}
  {{- fail (printf "%s must not trust an IPv6 /1 half-space; configure explicit ingress proxy CIDRs" $fieldPath) -}}
{{- end -}}
{{- if $hasBroadIPv6UniqueLocal -}}
  {{- fail (printf "%s must not trust the IPv6 unique-local block fc00::/7 or a supernet covering it; use a narrower explicit ingress CIDR" $fieldPath) -}}
{{- end -}}
{{- if $hasBroadIPv6GlobalUnicast -}}
  {{- fail (printf "%s must not trust the IPv6 global-unicast block 2000::/3 or a supernet covering it; use a narrower explicit ingress CIDR" $fieldPath) -}}
{{- end -}}
{{- if not $hasNonLoopbackPeer -}}
  {{- fail (printf "%s requires explicit non-loopback ingress proxy CIDRs" $fieldPath) -}}
{{- end -}}
{{- end -}}
{{/* Render a first-party image by immutable digest when one is supplied. */}}
{{- define "university-ecosystem.image" -}}
{{- $root := .root -}}
{{- $image := .image -}}
{{- $global := $root.Values.global | default dict -}}
{{- $registry := $global.imageRegistry | default "" -}}
{{- $digest := $image.digest | default "" -}}
{{- if and (not $digest) (eq $image.repository "university-backend") -}}
{{- $digest = $global.backendImageDigest | default "" -}}
{{- end -}}
{{- if $digest -}}
{{- printf "%s/%s@%s" $registry $image.repository $digest | trimPrefix "/" -}}
{{- else -}}
{{- $tag := $image.tag | default $global.imageTag | default $root.Chart.AppVersion -}}
{{- printf "%s/%s:%s" $registry $image.repository $tag | trimPrefix "/" -}}
{{- end -}}
{{- end }}

{{/*
Public frontend origin. An explicit backend.config.frontendOrigin wins;
otherwise an enabled Ingress or Gateway API edge derives it from the first
configured ingress host. Without either source, the application's local
development default remains in effect.
*/}}
{{- define "university-ecosystem.frontendOrigin" -}}
{{- if .Values.backend.config.frontendOrigin -}}
{{- .Values.backend.config.frontendOrigin | trimSuffix "/" -}}
{{- else if and (or .Values.ingress.enabled .Values.gatewayApi.enabled) .Values.ingress.hosts -}}
{{- printf "https://%s" (index .Values.ingress.hosts 0).host -}}
{{- end -}}
{{- end }}

{{/* Address of stored files. Chat files need a full one, so a path gets the origin of the website. */}}
{{- define "university-ecosystem.storageBaseURL" -}}
{{- $base := .Values.backend.config.storageS3BaseURL -}}
{{- if hasPrefix "/" $base -}}{{- include "university-ecosystem.frontendOrigin" . -}}{{- end -}}
{{- $base -}}
{{- end }}

{{/* Name of the Secret containing application credentials and JWT keys. */}}
{{- define "university-ecosystem.applicationSecretName" -}}
{{- default (printf "%s-secrets" .Release.Name) .Values.applicationSecrets.existingSecret -}}
{{- end }}

{{/*
Create a default fully qualified app name.
We truncate at 63 chars because some Kubernetes name fields are limited to this (by the DNS naming spec).
If release name contains chart name it will be used as a full name.
*/}}
{{- define "university-ecosystem.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}


{{/*
Keep first-party Service names within 63 characters without losing the component.
Already-valid short names and the root fullname remain unchanged.
*/}}
{{/*
with internalHttpMTLS enabled the backend listener requires a SPIFFE client
certificate, so the two public backend routes that remain (/static and /.well-known)
are served through the gateway, which reaches the backend over mTLS. Every other path
keeps its configured service. With the flag off this returns the configured service
unchanged, so the flag-off render is unaffected.
*/}}
{{- define "university-ecosystem.publicRouteService" -}}
{{- $service := .service -}}
{{- if and .root.Values.internalHttpMTLS.enabled (eq .service "backend") (or (eq .path "/static") (eq .path "/.well-known")) -}}
{{- $service = "gateway" -}}
{{- end -}}
{{- $service -}}
{{- end -}}

{{- define "university-ecosystem.componentName" -}}
{{- $suffix := printf "-%s" .component -}}
{{- $budget := int (sub 63 (len $suffix)) -}}
{{- $base := include "university-ecosystem.fullname" .root -}}
{{- printf "%s%s" ($base | trunc $budget | trimSuffix "-") $suffix -}}
{{- end -}}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "university-ecosystem.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "university-ecosystem.labels" -}}
helm.sh/chart: {{ include "university-ecosystem.chart" . }}
{{ include "university-ecosystem.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "university-ecosystem.selectorLabels" -}}
app.kubernetes.io/name: {{ include "university-ecosystem.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
TCP 443 egress for backup, backend, file-processor and outbox-worker.
Public destinations are reachable; cluster, private and link-local ranges are
excepted, including cloud metadata. Owner-verified private HTTPS endpoints are
added explicitly through networkPolicy.httpsEgress.privateCIDRs.
*/}}
{{- define "university-ecosystem.httpsEgressRules" -}}
- to:
    - ipBlock:
        cidr: "0.0.0.0/0"
        except:
{{- range .Values.networkPolicy.httpsEgress.exceptIPv4CIDRs }}
          - {{ . | quote }}
{{- end }}
    - ipBlock:
        cidr: "::/0"
        except:
{{- range .Values.networkPolicy.httpsEgress.exceptIPv6CIDRs }}
          - {{ . | quote }}
{{- end }}
  ports:
    - protocol: TCP
      port: 443
{{- include "university-ecosystem.validateEgressCIDRs" (dict "path" "networkPolicy.httpsEgress.privateCIDRs" "cidrs" .Values.networkPolicy.httpsEgress.privateCIDRs) }}
{{- range $cidr := .Values.networkPolicy.httpsEgress.privateCIDRs }}
- to:
    - ipBlock:
        cidr: {{ $cidr | quote }}
  ports:
    - protocol: TCP
      port: 443
{{- end }}
{{- end -}}

{{/*
Owner-declared egress CIDR validation. Entries must be IPv4
CIDRs with prefix /8 to /32 or IPv6 CIDRs with prefix /16 to /128; broader
ranges would open a large part of the address space by a single typo. Address
semantics are left to Kubernetes.
*/}}
{{- define "university-ecosystem.validateEgressCIDRs" -}}
{{- range $cidr := .cidrs -}}
  {{- $value := toString $cidr -}}
  {{- if regexMatch "/0$" $value -}}
    {{- fail (printf "%s entry %q must not be a /0 range" $.path $value) -}}
  {{- end -}}
  {{- $validIPv4 := regexMatch "^((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])/(8|9|[12][0-9]|3[0-2])$" $value -}}
  {{- $validIPv6 := regexMatch "^([0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4}){7}|::([0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4}){0,6})?|[0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4}){0,6}::|[0-9A-Fa-f]{1,4}::[0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4}){0,5}|[0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4}){1}::[0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4}){0,4}|[0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4}){2}::[0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4}){0,3}|[0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4}){3}::[0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4}){0,2}|[0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4}){4}::[0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4}){0,1}|[0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4}){5}::[0-9A-Fa-f]{1,4})/(1[6-9]|[2-9][0-9]|1[01][0-9]|12[0-8])$" $value -}}
  {{- if not (or $validIPv4 $validIPv6) -}}
    {{- fail (printf "%s entry %q must be an IPv4 CIDR with prefix /8 to /32 or an IPv6 CIDR with prefix /16 to /128" $.path $value) -}}
  {{- end -}}
{{- end -}}
{{- end -}}

{{/*
Endpoint classification for NetworkPolicy egress checks. Input dict:
endpoint (URL or host[:port]) and namespace. Returns "" when the endpoint is
empty, "in-cluster" for a single-label service name or a name under the release
namespace (svc or svc.cluster.local), and "external" for everything else.
*/}}
{{- define "university-ecosystem.endpointAuthority" -}}
{{- $value := regexReplaceAll "^[A-Za-z][A-Za-z0-9+.-]*://" (toString .) "" -}}
{{- $value = regexReplaceAll "[/?#].*$" $value "" -}}
{{- regexReplaceAll "^.*@" $value "" -}}
{{- end -}}

{{- define "university-ecosystem.endpointClass" -}}
{{- $authority := include "university-ecosystem.endpointAuthority" .endpoint -}}
{{- $host := regexReplaceAll ":[0-9]*$" $authority "" -}}
{{- if eq $host "" -}}
{{- else if regexMatch "^[a-z0-9]([-a-z0-9]*[a-z0-9])?$" $host -}}
in-cluster
{{- else if or (hasSuffix (printf ".%s.svc" .namespace) $host) (hasSuffix (printf ".%s.svc.cluster.local" .namespace) $host) -}}
in-cluster
{{- else -}}
external
{{- end -}}
{{- end -}}

{{- define "university-ecosystem.endpointPort" -}}
{{- $authority := include "university-ecosystem.endpointAuthority" . -}}
{{- trimPrefix ":" (regexFind ":[0-9]+$" $authority) -}}
{{- end -}}

{{/* Temporal keeps app.kubernetes.io/name=temporal: the file processor's egress rule selects it. */}}
{{- define "university-ecosystem.temporalSelectorLabels" -}}
app.kubernetes.io/name: temporal
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: temporal
{{- end }}

{{- define "university-ecosystem.temporalLabels" -}}
helm.sh/chart: {{ include "university-ecosystem.chart" . }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{ include "university-ecosystem.temporalSelectorLabels" . }}
{{- end }}

{{/*
The file processor trusts the frontend certificate of the in-chart Temporal
server, as in docker-compose.prod-tls.yml. Both helpers are empty when it is off.
*/}}
{{- define "university-ecosystem.temporalTrustMounts" -}}
{{- $mounts := list -}}
{{- if .Values.temporal.server.enabled -}}
{{- $mounts = list (dict "id" "temporal" "keys" (list "ca.crt") "secretName" .Values.temporal.server.existingSecret) -}}
{{- end -}}
{{- toJson $mounts -}}
{{- end -}}

{{/* SSL_CERT_DIR appends the mounted CA directory while keeping /etc/ssl/certs/ca-certificates.crt. */}}
{{- define "university-ecosystem.temporalTrustEnv" -}}
{{- if .Values.temporal.server.enabled -}}
- name: SSL_CERT_DIR
  value: {{ printf "/run/secrets/%s" .Values.temporal.server.existingSecret | quote }}
{{- end -}}
{{- end -}}

{{/* Egress to temporal.server.database.port, restricted to the declared PostgreSQL peer. */}}
{{- define "university-ecosystem.temporalDatabaseEgressRules" -}}
{{- $db := .Values.temporal.server.database -}}
- to:
{{- range $cidr := $db.egressCIDRs }}
    - ipBlock:
        cidr: {{ $cidr | quote }}
{{- end }}
{{- if not $db.egressCIDRs }}
    - namespaceSelector:
        matchLabels:
          {{- toYaml $db.namespaceSelector | nindent 10 }}
      podSelector:
        matchLabels:
          {{- toYaml $db.podSelector | nindent 10 }}
{{- end }}
  ports:
    - protocol: TCP
      port: {{ $db.port | int }}
{{- end -}}

{{/*
Mail and Web Push of the two Python workloads that send them. The chart takes
neither the SMTP password nor the VAPID private key as a value: both are keys of
the existing application Secret. A password is mounted only when both smtp.host and smtp.user are set and the
private key only with a public key, so a release that uses neither needs neither.
*/}}
{{- define "university-ecosystem.deliverySecretKeys" -}}
{{- $keys := list -}}
{{- if and .Values.smtp.host .Values.smtp.user -}}
  {{- $keys = append $keys "smtp-password" -}}
{{- end -}}
{{- if .Values.webPush.publicKey -}}
  {{- $keys = append $keys "vapid-private-key" -}}
{{- end -}}
{{- toJson $keys -}}
{{- end -}}

{{/* The names deliveryEnv renders; the env maps of the workloads must not repeat them. */}}
{{- define "university-ecosystem.deliveryEnvNames" -}}
{{- $names := list -}}
{{- if .Values.smtp.host -}}
  {{- $names = list "SMTP_HOST" "SMTP_PORT" "SMTP_SECURITY" "SMTP_USER" "SMTP_PASSWORD" "SMTP_PASSWORD_FILE" "MAIL_FROM" -}}
{{- end -}}
{{- if .Values.webPush.publicKey -}}
  {{- $names = concat $names (list "VAPID_PUBLIC_KEY" "VAPID_PRIVATE_KEY" "VAPID_PRIVATE_KEY_FILE" "VAPID_SUBJECT") -}}
{{- end -}}
{{- toJson $names -}}
{{- end -}}

{{/* Input dict: root and applicationSecret (the mounted Secret name). */}}
{{- define "university-ecosystem.deliveryEnv" -}}
{{- $smtp := .root.Values.smtp -}}
{{- $push := .root.Values.webPush -}}
{{- $entries := list -}}
{{- if $smtp.host -}}
  {{- $entries = concat $entries (list (dict "name" "SMTP_HOST" "value" $smtp.host) (dict "name" "SMTP_PORT" "value" (toString (int $smtp.port))) (dict "name" "SMTP_SECURITY" "value" $smtp.security)) -}}
  {{- if $smtp.from -}}
    {{- $entries = append $entries (dict "name" "MAIL_FROM" "value" $smtp.from) -}}
  {{- end -}}
  {{- if $smtp.user -}}
    {{- $entries = concat $entries (list (dict "name" "SMTP_USER" "value" $smtp.user) (dict "name" "SMTP_PASSWORD_FILE" "value" (printf "/run/secrets/%s/smtp-password" .applicationSecret))) -}}
  {{- end -}}
{{- end -}}
{{- if $push.publicKey -}}
  {{- $entries = concat $entries (list (dict "name" "VAPID_PUBLIC_KEY" "value" $push.publicKey) (dict "name" "VAPID_PRIVATE_KEY_FILE" "value" (printf "/run/secrets/%s/vapid-private-key" .applicationSecret))) -}}
  {{- if $push.subject -}}
    {{- $entries = append $entries (dict "name" "VAPID_SUBJECT" "value" $push.subject) -}}
  {{- end -}}
{{- end -}}
{{- if $entries -}}
  {{- toYaml $entries -}}
{{- end -}}
{{- end -}}

{{/* Egress to smtp.host: smtp.port only, to the one peer that values declare. */}}
{{- define "university-ecosystem.mailEgressRules" -}}
{{- if .Values.smtp.host -}}
- to:
{{- range $cidr := .Values.smtp.egressCIDRs }}
    - ipBlock:
        cidr: {{ $cidr | quote }}
{{- end }}
{{- if not .Values.smtp.egressCIDRs }}
    - namespaceSelector:
        matchLabels:
          {{- toYaml .Values.smtp.namespaceSelector | nindent 10 }}
      podSelector:
        matchLabels:
          {{- toYaml .Values.smtp.podSelector | nindent 10 }}
{{- end }}
  ports:
    - protocol: TCP
      port: {{ .Values.smtp.port | int }}
{{- end -}}
{{- end -}}

{{/*
Egress of the API and the outbox worker to the in-cluster MinIO that
backend.config.storageS3EndpointURL names, on its URL port. An external store is
reached through the public HTTPS rule.
*/}}
{{- define "university-ecosystem.objectStoreEgressRules" -}}
{{- if has .Values.backend.config.storageBackend (list "s3" "minio") -}}
{{- $endpoint := .Values.backend.config.storageS3EndpointURL -}}
{{- if eq (include "university-ecosystem.endpointClass" (dict "endpoint" $endpoint "namespace" .Release.Namespace)) "in-cluster" -}}
- to:
    - podSelector:
        matchLabels:
          app.kubernetes.io/name: minio
  ports:
    - protocol: TCP
      port: {{ include "university-ecosystem.endpointPort" $endpoint | int }}
{{- end -}}
{{- end -}}
{{- end -}}
