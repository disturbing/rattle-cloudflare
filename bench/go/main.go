package main

import (
	"encoding/json"
	"io"
	"net/http"
	"sort"
	"strconv"

	"github.com/syumai/workers-go"
	"github.com/syumai/workers-go/cloudflare/kv"
)

func main() {
	http.HandleFunc("/hello", func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "Hello, World!") })
	http.HandleFunc("/json", func(w http.ResponseWriter, request *http.Request) {
		var input Input
		if err := json.NewDecoder(request.Body).Decode(&input); err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		w.Header().Set("content-type", "application/json")
		output, _ := json.Marshal(totals(input))
		w.Write(output)
	})
	http.HandleFunc("/primes", func(w http.ResponseWriter, _ *http.Request) {
		io.WriteString(w, strconv.Itoa(primes(1_000_000)))
	})
	http.HandleFunc("/mandelbrot", func(w http.ResponseWriter, _ *http.Request) {
		io.WriteString(w, strconv.Itoa(mandelbrot(200, 100)))
	})
	http.HandleFunc("/kv", func(w http.ResponseWriter, _ *http.Request) {
		namespace, err := kv.NewNamespace("BENCH")
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		value, err := namespace.GetString("value", nil)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		io.WriteString(w, value)
	})
	workers.Serve(nil)
}

type Input struct {
	Orders []struct {
		Customer string `json:"customer"`
		Items    []struct {
			Quantity int64 `json:"quantity"`
			Cents    int64 `json:"cents"`
		} `json:"items"`
	} `json:"orders"`
}

type Customer struct {
	Name  string `json:"name"`
	Cents int64  `json:"cents"`
}

type Output struct {
	Orders    int        `json:"orders"`
	Cents     int64      `json:"cents"`
	Customers []Customer `json:"customers"`
}

// What each customer spent, by name.
func totals(input Input) Output {
	spent := map[string]int64{}
	var total int64
	for _, order := range input.Orders {
		var cents int64
		for _, item := range order.Items {
			cents += item.Quantity * item.Cents
		}
		total += cents
		spent[order.Customer] += cents
	}
	customers := make([]Customer, 0, len(spent))
	for name, cents := range spent {
		customers = append(customers, Customer{name, cents})
	}
	sort.Slice(customers, func(a, b int) bool { return customers[a].Name < customers[b].Name })
	return Output{len(input.Orders), total, customers}
}

func primes(limit int) int {
	composite := make([]uint8, limit)
	count := 0
	for n := 2; n < limit; n++ {
		if composite[n] == 0 {
			count++
			// Past the root there is nothing to cross out, and n * n might not fit in 32 bits.
			multiple := limit
			if n <= limit/n {
				multiple = n * n
			}
			for ; multiple < limit; multiple += n {
				composite[multiple] = 1
			}
		}
	}
	return count
}

func mandelbrot(size, most int) int {
	inside := 0
	for row := 0; row < size; row++ {
		for column := 0; column < size; column++ {
			cx := 3*float64(column)/float64(size) - 2
			cy := 3*float64(row)/float64(size) - 1.5
			x, y, step := 0.0, 0.0, 0
			for step < most && x*x+y*y <= 4 {
				x, y = x*x-y*y+cx, 2*x*y+cy
				step++
			}
			if step == most {
				inside++
			}
		}
	}
	return inside
}
