// FlightWeb flight-data proxy.
//
// Runs as a Tiana Function so the AirLabs / AviationStack keys stay in the
// platform secret vault. The local FlightWeb server calls this endpoint and
// only receives normalized, public flight information.
package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/tianacloud/sdk-go/function"
)

const (
	maxResponseBytes = 1 << 20
	lookupBudget     = 6500 * time.Millisecond
	upstreamBudget   = 3500 * time.Millisecond
)

var callsignPattern = regexp.MustCompile(`^[A-Z0-9]{2,8}$`)

type airport struct {
	IATA      string `json:"iata,omitempty"`
	ICAO      string `json:"icao,omitempty"`
	Name      string `json:"name,omitempty"`
	Terminal  string `json:"terminal,omitempty"`
	Gate      string `json:"gate,omitempty"`
	Sched     string `json:"sched,omitempty"`
	Estimated string `json:"estimated,omitempty"`
	Actual    string `json:"actual,omitempty"`
}

type flightInfo struct {
	Found         bool    `json:"found"`
	Source        string  `json:"source,omitempty"`
	Callsign      string  `json:"callsign,omitempty"`
	FlightICAO    string  `json:"flightIcao,omitempty"`
	FlightIATA    string  `json:"flightIata,omitempty"`
	AirlineICAO   string  `json:"airlineIcao,omitempty"`
	AirlineIATA   string  `json:"airlineIata,omitempty"`
	AirlineName   string  `json:"airlineName,omitempty"`
	Status        string  `json:"status,omitempty"`
	Origin        airport `json:"origin,omitempty"`
	Destination   airport `json:"destination,omitempty"`
	DelayMin      *int    `json:"delayMin,omitempty"`
	UpdatedAt     string  `json:"updatedAt,omitempty"`
	Normalization string  `json:"normalization,omitempty"`
}

type candidate struct {
	kind  string // flight_icao or flight_iata
	value string
}

type airlabsFlight struct {
	Hex          string `json:"hex"`
	RegNumber    string `json:"reg_number"`
	AircraftICAO string `json:"aircraft_icao"`
	AirlineICAO  string `json:"airline_icao"`
	AirlineIATA  string `json:"airline_iata"`
	FlightNumber string `json:"flight_number"`
	FlightICAO   string `json:"flight_icao"`
	FlightIATA   string `json:"flight_iata"`
	DepICAO      string `json:"dep_icao"`
	DepIATA      string `json:"dep_iata"`
	DepTerminal  string `json:"dep_terminal"`
	DepGate      string `json:"dep_gate"`
	DepTime      string `json:"dep_time"`
	DepEstimated string `json:"dep_estimated"`
	DepActual    string `json:"dep_actual"`
	ArrICAO      string `json:"arr_icao"`
	ArrIATA      string `json:"arr_iata"`
	ArrTerminal  string `json:"arr_terminal"`
	ArrGate      string `json:"arr_gate"`
	ArrTime      string `json:"arr_time"`
	ArrEstimated string `json:"arr_estimated"`
	ArrActual    string `json:"arr_actual"`
	DepDelayed   *int   `json:"dep_delayed"`
	ArrDelayed   *int   `json:"arr_delayed"`
	Delayed      *int   `json:"delayed"`
	Updated      int64  `json:"updated"`
	Status       string `json:"status"`
}

type aviationStackAirport struct {
	Airport   string `json:"airport"`
	Timezone  string `json:"timezone"`
	IATA      string `json:"iata"`
	ICAO      string `json:"icao"`
	Terminal  string `json:"terminal"`
	Gate      string `json:"gate"`
	Delay     *int   `json:"delay"`
	Scheduled string `json:"scheduled"`
	Estimated string `json:"estimated"`
	Actual    string `json:"actual"`
}

type aviationStackFlight struct {
	FlightDate   string                 `json:"flight_date"`
	FlightStatus string                 `json:"flight_status"`
	Departure    aviationStackAirport   `json:"departure"`
	Arrival      aviationStackAirport   `json:"arrival"`
	Airline      map[string]interface{} `json:"airline"`
	Flight       map[string]interface{} `json:"flight"`
}

type aviationStackEnvelope struct {
	Data  []aviationStackFlight `json:"data"`
	Error *struct {
		Code string `json:"code"`
		Type string `json:"type"`
		Info string `json:"info"`
	} `json:"error"`
}

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", handleHealth)
	mux.HandleFunc("/lookup", handleLookup)
	if err := http.ListenAndServe(":"+os.Getenv("PORT"), mux); err != nil {
		panic(err)
	}
}

func handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"ok": "true"})
}

func handleLookup(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}

	params, err := function.ReadConfig()
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "config unavailable"})
		return
	}
	proxyToken, _ := params.Get("PROXY_TOKEN")
	if proxyToken == "" {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "proxy token not configured"})
		return
	}
	gotToken := r.Header.Get("X-FlightWeb-Token")
	if subtle.ConstantTimeCompare([]byte(gotToken), []byte(proxyToken)) != 1 {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "forbidden"})
		return
	}

	query := r.URL.Query()
	candidates := queryCandidates(query)
	if len(candidates) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid callsign"})
		return
	}

	airlabsKey, _ := params.Get("AIRLABS_API_KEY")
	aviationKey, _ := params.Get("AVIATIONSTACK_API_KEY")
	if airlabsKey == "" && aviationKey == "" {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "flight providers not configured"})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), lookupBudget)
	defer cancel()
	client := &http.Client{Timeout: upstreamBudget}

	if airlabsKey != "" {
		for _, c := range candidates {
			info, err := lookupAirlabs(ctx, client, airlabsKey, c)
			if err != nil {
				continue
			}
			if info != nil && info.Found {
				writeJSON(w, http.StatusOK, info)
				return
			}
		}
	}
	if aviationKey != "" {
		for _, c := range candidates {
			info, err := lookupAviationStack(ctx, client, aviationKey, c)
			if err != nil {
				continue
			}
			if info != nil && info.Found {
				writeJSON(w, http.StatusOK, info)
				return
			}
		}
	}

	writeJSON(w, http.StatusOK, flightInfo{Found: false})
}

func queryCandidates(q url.Values) []candidate {
	seen := make(map[string]bool)
	out := make([]candidate, 0, 4)
	add := func(kind, raw string) {
		value := strings.ToUpper(strings.TrimSpace(raw))
		if !callsignPattern.MatchString(value) || seen[value] {
			return
		}
		seen[value] = true
		out = append(out, candidate{kind: kind, value: value})
	}
	add("flight_icao", q.Get("icao"))
	add("flight_iata", q.Get("iata"))
	add("flight_icao", q.Get("callsign"))
	return out
}

func lookupAirlabs(ctx context.Context, client *http.Client, key string, c candidate) (*flightInfo, error) {
	u := "https://airlabs.co/api/v9/flight?" + url.Values{
		"api_key": {key},
		c.kind:    {c.value},
	}.Encode()
	body, status, err := fetchCapped(ctx, client, u)
	if err != nil || status == http.StatusNotFound {
		return nil, err
	}
	if status == http.StatusNoContent {
		return nil, nil
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("airlabs HTTP %d", status)
	}
	var envelope struct {
		Response json.RawMessage `json:"response"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return nil, err
	}
	raw := body
	if len(envelope.Response) > 0 && string(envelope.Response) != "null" {
		raw = envelope.Response
	}
	var f airlabsFlight
	if err := json.Unmarshal(raw, &f); err != nil {
		// Some error payloads use `{"error": ...}` and no flight object.
		return nil, nil
	}
	if strings.TrimSpace(f.FlightICAO+f.FlightIATA+f.Hex) == "" {
		return nil, nil
	}
	info := projectAirlabs(f)
	info.Normalization = "airlabs/v9"
	return &info, nil
}

func projectAirlabs(f airlabsFlight) flightInfo {
	delay := firstInt(f.ArrDelayed, f.DepDelayed, f.Delayed)
	info := flightInfo{
		Found:       true,
		Source:      "airlabs",
		Callsign:    firstNonEmpty(f.FlightICAO, f.FlightIATA),
		FlightICAO:  strings.ToUpper(f.FlightICAO),
		FlightIATA:  strings.ToUpper(f.FlightIATA),
		AirlineICAO: strings.ToUpper(f.AirlineICAO),
		AirlineIATA: strings.ToUpper(f.AirlineIATA),
		Status:      normalizeStatus(f.Status),
		Origin: airport{
			IATA:      strings.ToUpper(f.DepIATA),
			ICAO:      strings.ToUpper(f.DepICAO),
			Terminal:  f.DepTerminal,
			Gate:      f.DepGate,
			Sched:     f.DepTime,
			Estimated: f.DepEstimated,
			Actual:    f.DepActual,
		},
		Destination: airport{
			IATA:      strings.ToUpper(f.ArrIATA),
			ICAO:      strings.ToUpper(f.ArrICAO),
			Terminal:  f.ArrTerminal,
			Gate:      f.ArrGate,
			Sched:     f.ArrTime,
			Estimated: f.ArrEstimated,
			Actual:    f.ArrActual,
		},
		DelayMin: delay,
	}
	if f.Updated > 0 {
		info.UpdatedAt = time.Unix(f.Updated, 0).UTC().Format(time.RFC3339)
	}
	return info
}

func lookupAviationStack(ctx context.Context, client *http.Client, key string, c candidate) (*flightInfo, error) {
	q := url.Values{
		"access_key": {key},
		"limit":      {"1"},
		c.kind:       {c.value},
	}
	u := "https://api.aviationstack.com/v1/flights?" + q.Encode()
	body, status, err := fetchCapped(ctx, client, u)
	if err != nil || status == http.StatusNotFound || status == http.StatusNoContent {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("aviationstack HTTP %d", status)
	}
	var envelope aviationStackEnvelope
	if err := json.Unmarshal(body, &envelope); err != nil {
		return nil, err
	}
	if envelope.Error != nil || len(envelope.Data) == 0 {
		return nil, nil
	}
	// Keep the first row that actually has a departure or arrival code.
	for _, f := range envelope.Data {
		if strings.TrimSpace(f.Departure.IATA+f.Departure.ICAO+f.Arrival.IATA+f.Arrival.ICAO) == "" {
			continue
		}
		info := projectAviationStack(f)
		info.Normalization = "aviationstack/v1"
		return &info, nil
	}
	return nil, nil
}

func projectAviationStack(f aviationStackFlight) flightInfo {
	delay := firstInt(f.Arrival.Delay, f.Departure.Delay)
	flightICAO := stringField(f.Flight, "icao")
	flightIATA := stringField(f.Flight, "iata")
	airlineICAO := stringField(f.Airline, "icao")
	airlineIATA := stringField(f.Airline, "iata")
	airlineName := stringField(f.Airline, "name")
	info := flightInfo{
		Found:       true,
		Source:      "aviationstack",
		Callsign:    firstNonEmpty(flightICAO, flightIATA),
		FlightICAO:  strings.ToUpper(flightICAO),
		FlightIATA:  strings.ToUpper(flightIATA),
		AirlineICAO: strings.ToUpper(airlineICAO),
		AirlineIATA: strings.ToUpper(airlineIATA),
		AirlineName: airlineName,
		Status:      normalizeStatus(f.FlightStatus),
		Origin: airport{
			IATA:      strings.ToUpper(f.Departure.IATA),
			ICAO:      strings.ToUpper(f.Departure.ICAO),
			Name:      f.Departure.Airport,
			Terminal:  f.Departure.Terminal,
			Gate:      f.Departure.Gate,
			Sched:     formatISOTime(f.Departure.Scheduled),
			Estimated: formatISOTime(f.Departure.Estimated),
			Actual:    formatISOTime(f.Departure.Actual),
		},
		Destination: airport{
			IATA:      strings.ToUpper(f.Arrival.IATA),
			ICAO:      strings.ToUpper(f.Arrival.ICAO),
			Name:      f.Arrival.Airport,
			Terminal:  f.Arrival.Terminal,
			Gate:      f.Arrival.Gate,
			Sched:     formatISOTime(f.Arrival.Scheduled),
			Estimated: formatISOTime(f.Arrival.Estimated),
			Actual:    formatISOTime(f.Arrival.Actual),
		},
		DelayMin: delay,
	}
	return info
}

func fetchCapped(ctx context.Context, client *http.Client, u string) ([]byte, int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "FlightWeb/1.0 (+https://github.com/PanYQ136/Flightweb)")
	res, err := client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, maxResponseBytes+1))
	if err != nil {
		return nil, res.StatusCode, err
	}
	if len(body) > maxResponseBytes {
		return nil, res.StatusCode, errors.New("upstream response too large")
	}
	return body, res.StatusCode, nil
}

func normalizeStatus(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "scheduled":
		return "scheduled"
	case "active", "en-route", "enroute", "in-flight":
		return "active"
	case "landed", "arrived":
		return "landed"
	case "cancelled", "canceled":
		return "cancelled"
	case "diverted":
		return "diverted"
	default:
		return strings.ToLower(strings.TrimSpace(raw))
	}
}

func stringField(m map[string]interface{}, key string) string {
	if m == nil {
		return ""
	}
	if v, ok := m[key]; ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func firstInt(values ...*int) *int {
	for _, v := range values {
		if v != nil {
			return v
		}
	}
	return nil
}

func formatISOTime(raw string) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	if t, err := time.Parse(time.RFC3339, raw); err == nil {
		return t.Format("2006-01-02 15:04")
	}
	return raw
}

func writeJSON(w http.ResponseWriter, status int, value interface{}) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
