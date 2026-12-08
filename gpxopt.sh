#!/bin/bash
for f in $*; do
  echo $f
  sed -E 's/(<ele>[0-9]*)([.][0-9]*)/\1/' $f|sed 's/\r$//' > $f.opt
  mv $f.opt $f
done
